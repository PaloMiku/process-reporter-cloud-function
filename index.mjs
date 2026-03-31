import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_PORT = 8787;
const DEFAULT_PATH = "/report";
const MAX_BODY_BYTES = 64 * 1024;
const MAX_EVENTS_PER_MINUTE = 120;
const DEFAULT_PUBLIC_CACHE_SECONDS = 15;
const DEFAULT_OFFLINE_TIMEOUT_SECONDS = 300;

const rateBuckets = new Map();
let latestRecordCache = null;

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

function resolveCorsOrigin(headers, rawAllowOrigins = "") {
  const allowedOrigins = parseAllowedOrigins(rawAllowOrigins);
  if (allowedOrigins.length === 0) {
    return "";
  }

  if (allowedOrigins.includes("*")) {
    return "*";
  }

  const reqOrigin = String(headers.origin || headers.Origin || "").trim();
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

  return { statusCode, headers, body: JSON.stringify(payload) };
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

  return { statusCode, headers, body: "" };
}

function safeEquals(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  if (left.length !== right.length) {
    return false;
  }
  return crypto.timingSafeEqual(left, right);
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

  if (payload.window && typeof payload.window !== "object") {
    return "window must be object";
  }

  if (payload.media && typeof payload.media !== "object") {
    return "media must be object";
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

function appendEvent(record) {
  const filename = process.env.REPORT_OUTPUT_FILE || path.join(__dirname, "data", "reports.ndjson");
  const line = `${JSON.stringify(record)}\n`;
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.appendFileSync(filename, line, "utf8");
  latestRecordCache = record;
}

function readLatestEvent() {
  if (latestRecordCache) {
    return latestRecordCache;
  }

  const filename = process.env.REPORT_OUTPUT_FILE || path.join(__dirname, "data", "reports.ndjson");
  if (!fs.existsSync(filename)) {
    return null;
  }

  const text = fs.readFileSync(filename, "utf8");
  const lines = text.split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      latestRecordCache = JSON.parse(lines[i]);
      return latestRecordCache;
    } catch {
      // ignore broken line and keep scanning backward
    }
  }

  return null;
}

function toPublicRecord(record) {
  return {
    requestId: String(record.requestId || ""),
    receivedAt: Number(record.receivedAt || 0),
    payload: record.payload || null,
  };
}

function getPaths() {
  const reportPath = process.env.REPORT_PATH || DEFAULT_PATH;
  const latestPath = process.env.REPORT_LATEST_PATH || `${reportPath}/latest`;
  return { reportPath, latestPath };
}

function getPublicCacheSeconds() {
  const value = Number(process.env.PUBLIC_CACHE_SECONDS || DEFAULT_PUBLIC_CACHE_SECONDS);
  if (!Number.isFinite(value) || value < 0) {
    return DEFAULT_PUBLIC_CACHE_SECONDS;
  }
  return Math.floor(value);
}

function getOfflineTimeoutSeconds() {
  const value = Number(process.env.OFFLINE_TIMEOUT_SECONDS || DEFAULT_OFFLINE_TIMEOUT_SECONDS);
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

function isReadAuthRequired() {
  const value = String(process.env.REQUIRE_READ_TOKEN || "false").toLowerCase().trim();
  return value === "1" || value === "true" || value === "yes";
}

function isReadAuthorized(headers) {
  if (!isReadAuthRequired()) {
    return true;
  }

  const expectedToken = String(process.env.REPORT_TOKEN || "").trim();
  const authHeader = headers.authorization || headers.Authorization || "";
  const providedToken = getBearerToken(String(authHeader));
  return Boolean(expectedToken && providedToken && safeEquals(providedToken, expectedToken));
}

export async function processReport({ method, headers, bodyText, remoteAddress = "unknown" }) {
  const rawAllowOrigins = process.env.ALLOW_ORIGIN || process.env.ALLOW_ORIGINS || "";
  const allowOrigin = resolveCorsOrigin(headers, rawAllowOrigins);

  if (method === "OPTIONS") {
    return jsonResponse(204, {}, allowOrigin);
  }

  if (method !== "POST") {
    return jsonResponse(405, { ok: false, error: "method_not_allowed" }, allowOrigin);
  }

  const expectedToken = String(process.env.REPORT_TOKEN || "").trim();
  if (!expectedToken) {
    return jsonResponse(500, { ok: false, error: "server_token_not_configured" }, allowOrigin);
  }

  const authHeader = headers.authorization || headers.Authorization || "";
  const providedToken = getBearerToken(String(authHeader));

  if (!providedToken || !safeEquals(providedToken, expectedToken)) {
    return jsonResponse(401, { ok: false, error: "invalid_token" }, allowOrigin);
  }

  const maxPerMinute = Number(process.env.RATE_LIMIT_PER_MINUTE || MAX_EVENTS_PER_MINUTE);
  const clientKey = `${remoteAddress}:${providedToken.slice(0, 8)}`;

  if (isRateLimited(clientKey, maxPerMinute)) {
    return jsonResponse(429, { ok: false, error: "rate_limited" }, allowOrigin);
  }

  let payload;
  try {
    payload = JSON.parse(bodyText || "{}");
  } catch {
    return jsonResponse(400, { ok: false, error: "invalid_json" }, allowOrigin);
  }

  const validationError = validatePayload(payload);
  if (validationError) {
    return jsonResponse(400, { ok: false, error: "invalid_payload", detail: validationError }, allowOrigin);
  }

  const normalized = pickAllowed(payload);
  const requestId = crypto.randomUUID();
  const receivedAt = Date.now();

  appendEvent({
    requestId,
    receivedAt,
    remoteAddress,
    payload: normalized,
  });

  return jsonResponse(200, { ok: true, requestId, receivedAt }, allowOrigin);
}

export function processReadLatest({ method, headers }) {
  const rawAllowOrigins = process.env.ALLOW_ORIGIN || process.env.ALLOW_ORIGINS || "";
  const allowOrigin = resolveCorsOrigin(headers, rawAllowOrigins);
  const publicCacheSeconds = getPublicCacheSeconds();
  const offlineTimeoutSeconds = getOfflineTimeoutSeconds();

  if (method === "OPTIONS") {
    return jsonResponse(204, {}, allowOrigin);
  }

  if (method !== "GET") {
    return jsonResponse(405, { ok: false, error: "method_not_allowed" }, allowOrigin);
  }

  if (!isReadAuthorized(headers)) {
    return jsonResponse(401, { ok: false, error: "invalid_token" }, allowOrigin);
  }

  const latest = readLatestEvent();
  const latestPublic = latest ? toPublicRecord(latest) : null;
  const presence = getPresence(latest, offlineTimeoutSeconds);
  const cacheSeconds = getEffectiveCacheSeconds(publicCacheSeconds, presence);
  const etag = latest
    ? `W/\"latest-${latest.requestId || "none"}-${latest.receivedAt || 0}-${presence.status}\"`
    : 'W/"latest-none-offline"';
  const ifNoneMatch = String(headers["if-none-match"] || headers["If-None-Match"] || "").trim();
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

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("payload_too_large"));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", reject);
  });
}

export async function nodeHandler(req, res) {
  try {
    const { reportPath, latestPath } = getPaths();
    const url = new URL(req.url || "/", "http://localhost");
    let result;

    if (url.pathname === reportPath) {
      const bodyText = await readBody(req);
      result = await processReport({
        method: req.method,
        headers: req.headers,
        bodyText,
        remoteAddress: req.socket?.remoteAddress || "unknown",
      });
    } else if (url.pathname === latestPath) {
      result = processReadLatest({
        method: req.method,
        headers: req.headers,
      });
    } else {
      const rawAllowOrigins = process.env.ALLOW_ORIGIN || process.env.ALLOW_ORIGINS || "";
      const allowOrigin = resolveCorsOrigin(req.headers, rawAllowOrigins);
      result = jsonResponse(404, { ok: false, error: "not_found" }, allowOrigin);
    }

    Object.entries(result.headers).forEach(([k, v]) => res.setHeader(k, v));
    res.statusCode = result.statusCode;
    res.end(result.body);
  } catch (error) {
    if (error && error.message === "payload_too_large") {
      const result = jsonResponse(413, { ok: false, error: "payload_too_large" });
      Object.entries(result.headers).forEach(([k, v]) => res.setHeader(k, v));
      res.statusCode = result.statusCode;
      res.end(result.body);
      return;
    }

    const result = jsonResponse(500, { ok: false, error: "internal_error" });
    Object.entries(result.headers).forEach(([k, v]) => res.setHeader(k, v));
    res.statusCode = result.statusCode;
    res.end(result.body);
  }
}

export default async function serverlessHandler(req, res) {
  return nodeHandler(req, res);
}

if (process.argv[1] === __filename) {
  const port = Number(process.env.PORT || DEFAULT_PORT);
  const { reportPath, latestPath } = getPaths();

  const server = http.createServer(nodeHandler);

  server.listen(port, "0.0.0.0", () => {
    console.log(`[process-reporter] listening on http://0.0.0.0:${port}${reportPath}`);
    console.log(`[process-reporter] public latest:  http://0.0.0.0:${port}${latestPath}`);
  });
}
