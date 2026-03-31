const MAX_BODY_BYTES = 64 * 1024;
const MAX_EVENTS_PER_MINUTE = 120;
const DEFAULT_PUBLIC_CACHE_SECONDS = 15;
const DEFAULT_OFFLINE_TIMEOUT_SECONDS = 300;

const rateBuckets = new Map();
let latestMemoryRecord = null;

function parseAllowedOrigins(raw = "") {
  const value = String(raw || "").trim();
  if (!value) {
    return [];
  }

  if (value === "*") {
    return ["*"];
  }

  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function resolveCorsOrigin(request, rawAllowOrigins = "") {
  const allowedOrigins = parseAllowedOrigins(rawAllowOrigins);
  if (allowedOrigins.length === 0) {
    return "";
  }

  if (allowedOrigins.includes("*")) {
    return "*";
  }

  const reqOrigin = String(request.headers.get("origin") || "").trim();
  if (!reqOrigin) {
    return "";
  }

  return allowedOrigins.includes(reqOrigin) ? reqOrigin : "";
}

function jsonResponse(statusCode, payload, corsOrigin = "", options = {}) {
  const cacheControl = options.cacheControl || "no-store";
  const extraHeaders = options.extraHeaders || {};
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": cacheControl,
    ...extraHeaders,
  };

  if (corsOrigin) {
    headers["access-control-allow-origin"] = corsOrigin;
    headers["access-control-allow-methods"] = "GET, POST, OPTIONS";
    headers["access-control-allow-headers"] = "Authorization, Content-Type";
    headers.vary = "Origin";
  }

  return new Response(JSON.stringify(payload), { status: statusCode, headers });
}

function noBodyResponse(statusCode, corsOrigin = "", options = {}) {
  const cacheControl = options.cacheControl || "no-store";
  const extraHeaders = options.extraHeaders || {};
  const headers = {
    "cache-control": cacheControl,
    ...extraHeaders,
  };

  if (corsOrigin) {
    headers["access-control-allow-origin"] = corsOrigin;
    headers["access-control-allow-methods"] = "GET, POST, OPTIONS";
    headers["access-control-allow-headers"] = "Authorization, Content-Type";
    headers.vary = "Origin";
  }

  return new Response(null, { status: statusCode, headers });
}

function getBearerToken(authorization = "") {
  const prefix = "Bearer ";
  if (!authorization.startsWith(prefix)) {
    return "";
  }
  return authorization.slice(prefix.length).trim();
}

function validatePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return "payload must be an object";
  }

  if (typeof payload.timestamp !== "number") {
    return "timestamp must be a number";
  }

  if (typeof payload.event !== "string" || payload.event.trim().length === 0) {
    return "event must be a non-empty string";
  }

  if (!(payload.window === null || typeof payload.window === "object")) {
    return "window must be object or null";
  }

  if (!(payload.media === null || typeof payload.media === "object")) {
    return "media must be object or null";
  }

  return "";
}

function pickAllowed(payload) {
  const normalized = {
    timestamp: payload.timestamp,
    event: payload.event,
    window: null,
    media: null,
  };

  if (payload.window && typeof payload.window === "object") {
    normalized.window = {
      windowId: String(payload.window.windowId || ""),
      appId: String(payload.window.appId || ""),
      appName: String(payload.window.appName || ""),
    };

    if (typeof payload.window.windowTitle === "string") {
      normalized.window.windowTitle = payload.window.windowTitle;
    }
  }

  if (payload.media && typeof payload.media === "object") {
    normalized.media = {
      playerIdentity: String(payload.media.playerIdentity || ""),
      trackTitle: String(payload.media.trackTitle || ""),
      trackArtist: String(payload.media.trackArtist || ""),
      trackAlbum: String(payload.media.trackAlbum || ""),
      trackArtUrl: String(payload.media.trackArtUrl || ""),
      isPlaying: payload.media.isPlaying === true,
    };
  }

  return normalized;
}

function isRateLimited(clientKey, maxPerMinute) {
  const now = Date.now();
  const minute = 60 * 1000;
  const bucket = rateBuckets.get(clientKey);

  if (!bucket || now - bucket.windowStart >= minute) {
    rateBuckets.set(clientKey, { count: 1, windowStart: now });
    return false;
  }

  bucket.count += 1;
  return bucket.count > maxPerMinute;
}

function toPublicRecord(record) {
  return {
    requestId: String(record.requestId || ""),
    receivedAt: Number(record.receivedAt || 0),
    payload: record.payload || null,
  };
}

function getReadAuthRequired(env) {
  const value = String(env.REQUIRE_READ_TOKEN || "false").toLowerCase().trim();
  return value === "1" || value === "true" || value === "yes";
}

function getReadAuthorized(request, env) {
  if (!getReadAuthRequired(env)) {
    return true;
  }

  const expectedToken = String(env.REPORT_TOKEN || "").trim();
  const providedToken = getBearerToken(request.headers.get("authorization") || "");
  return Boolean(expectedToken && providedToken && providedToken === expectedToken);
}

function getPublicCacheSeconds(env) {
  const value = Number(env.PUBLIC_CACHE_SECONDS || DEFAULT_PUBLIC_CACHE_SECONDS);
  if (!Number.isFinite(value) || value < 0) {
    return DEFAULT_PUBLIC_CACHE_SECONDS;
  }
  return Math.floor(value);
}

function getOfflineTimeoutSeconds(env) {
  const value = Number(env.OFFLINE_TIMEOUT_SECONDS || DEFAULT_OFFLINE_TIMEOUT_SECONDS);
  if (!Number.isFinite(value) || value <= 0) {
    return DEFAULT_OFFLINE_TIMEOUT_SECONDS;
  }
  return Math.floor(value);
}

function getPresence(latest, offlineTimeoutSeconds, now = Date.now()) {
  if (!latest || !latest.receivedAt) {
    return {
      isOnline: false,
      status: "offline",
      offlineAfterSeconds: offlineTimeoutSeconds,
      lastSeenAt: null,
      lastSeenAgeSeconds: null,
    };
  }

  const lastSeenAt = Number(latest.receivedAt || 0);
  const lastSeenAgeSeconds = Math.max(0, Math.floor((now - lastSeenAt) / 1000));
  const isOnline = lastSeenAgeSeconds < offlineTimeoutSeconds;

  return {
    isOnline,
    status: isOnline ? "online" : "offline",
    offlineAfterSeconds: offlineTimeoutSeconds,
    lastSeenAt,
    lastSeenAgeSeconds,
  };
}

function getEffectiveCacheSeconds(publicCacheSeconds, presence) {
  if (!presence.isOnline || presence.lastSeenAgeSeconds === null) {
    return publicCacheSeconds;
  }

  const secondsUntilOffline = Math.max(1, presence.offlineAfterSeconds - presence.lastSeenAgeSeconds);
  return Math.max(1, Math.min(publicCacheSeconds, secondsUntilOffline));
}

async function persistRecord(env, record) {
  if (env.REPORT_KV && typeof env.REPORT_KV.put === "function") {
    const key = `${record.receivedAt}:${record.requestId}`;
    await env.REPORT_KV.put(key, JSON.stringify(record), { expirationTtl: 7 * 24 * 3600 });
    await env.REPORT_KV.put("latest", JSON.stringify(record), { expirationTtl: 7 * 24 * 3600 });
    latestMemoryRecord = record;
    return;
  }

  latestMemoryRecord = record;
  console.log("[process-reporter]", JSON.stringify(record));
}

async function readLatestRecord(env) {
  if (env.REPORT_KV && typeof env.REPORT_KV.get === "function") {
    const latest = await env.REPORT_KV.get("latest");
    if (!latest) {
      return null;
    }

    try {
      return JSON.parse(latest);
    } catch {
      return null;
    }
  }

  return latestMemoryRecord;
}

export default {
  async fetch(request, env) {
    const routePath = String(env.REPORT_PATH || "/report");
    const latestPath = String(env.REPORT_LATEST_PATH || `${routePath}/latest`);
    const rawAllowOrigins = String(env.ALLOW_ORIGIN || env.ALLOW_ORIGINS || "");
    const allowOrigin = resolveCorsOrigin(request, rawAllowOrigins);
    const publicCacheSeconds = getPublicCacheSeconds(env);
    const offlineTimeoutSeconds = getOfflineTimeoutSeconds(env);

    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return jsonResponse(204, {}, allowOrigin);
    }

    if (url.pathname === latestPath) {
      if (request.method !== "GET") {
        return jsonResponse(405, { ok: false, error: "method_not_allowed" }, allowOrigin);
      }

      if (!getReadAuthorized(request, env)) {
        return jsonResponse(401, { ok: false, error: "invalid_token" }, allowOrigin);
      }

      const latest = await readLatestRecord(env);
      const latestPublic = latest ? toPublicRecord(latest) : null;
      const presence = getPresence(latest, offlineTimeoutSeconds);
      const cacheSeconds = getEffectiveCacheSeconds(publicCacheSeconds, presence);
      const etag = latest
        ? `W/\"latest-${latest.requestId || "none"}-${latest.receivedAt || 0}-${presence.status}\"`
        : 'W/"latest-none-offline"';
      const ifNoneMatch = String(request.headers.get("if-none-match") || "").trim();
      if (ifNoneMatch && ifNoneMatch === etag) {
        return noBodyResponse(304, allowOrigin, {
          cacheControl: `public, max-age=${cacheSeconds}, stale-while-revalidate=${cacheSeconds}`,
          extraHeaders: { etag },
        });
      }

      return jsonResponse(
        200,
        {
          ok: true,
          latest: latestPublic,
          presence,
        },
        allowOrigin,
        {
          cacheControl: `public, max-age=${cacheSeconds}, stale-while-revalidate=${cacheSeconds}`,
          extraHeaders: { etag },
        },
      );
    }

    if (url.pathname !== routePath) {
      return jsonResponse(404, { ok: false, error: "not_found" }, allowOrigin);
    }

    if (request.method !== "POST") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, allowOrigin);
    }

    const expectedToken = String(env.REPORT_TOKEN || "").trim();
    if (!expectedToken) {
      return jsonResponse(500, { ok: false, error: "server_token_not_configured" }, allowOrigin);
    }

    const providedToken = getBearerToken(request.headers.get("authorization") || "");
    if (!providedToken || providedToken !== expectedToken) {
      return jsonResponse(401, { ok: false, error: "invalid_token" }, allowOrigin);
    }

    const maxPerMinute = Number(env.RATE_LIMIT_PER_MINUTE || MAX_EVENTS_PER_MINUTE);
    const clientIp = request.headers.get("cf-connecting-ip") || "unknown";
    const clientKey = `${clientIp}:${providedToken.slice(0, 8)}`;

    if (isRateLimited(clientKey, maxPerMinute)) {
      return jsonResponse(429, { ok: false, error: "rate_limited" }, allowOrigin);
    }

    const contentLength = Number(request.headers.get("content-length") || "0");
    if (contentLength > MAX_BODY_BYTES) {
      return jsonResponse(413, { ok: false, error: "payload_too_large" }, allowOrigin);
    }

    let payload;
    try {
      payload = await request.json();
    } catch {
      return jsonResponse(400, { ok: false, error: "invalid_json" }, allowOrigin);
    }

    const validationError = validatePayload(payload);
    if (validationError) {
      return jsonResponse(400, { ok: false, error: "invalid_payload", detail: validationError }, allowOrigin);
    }

    const requestId = crypto.randomUUID();
    const receivedAt = Date.now();
    const normalized = pickAllowed(payload);

    await persistRecord(env, {
      requestId,
      receivedAt,
      remoteAddress: clientIp,
      payload: normalized,
    });

    return jsonResponse(200, { ok: true, requestId, receivedAt }, allowOrigin);
  },
};
