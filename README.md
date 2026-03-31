# Process Reporter 云函数

此目录提供 Process Reporter 的后端接收与公开读取能力，核心设计如下：

- 上传接口需要 token，防止被滥上传
- 读取接口默认不需要 token，方便静态博客直接调用
- 浏览器调用由 CORS 白名单控制

支持三种运行方式：

- Node HTTP 服务: [index.mjs](index.mjs)
- Node 风格 serverless handler: [index.mjs](index.mjs)
- Cloudflare Worker: [worker.mjs](worker.mjs)

## 接口契约

### 1. 上传接口（写入）

- 路径: POST /report
- 鉴权: 必须 Bearer token
- 用途: 插件上报窗口和媒体信息

请求头示例：

```http
Authorization: Bearer <REPORT_TOKEN>
Content-Type: application/json
```

请求体示例：

```json
{
  "timestamp": 1711929600000,
  "event": "window-event",
  "window": {
    "windowId": "0x03a00007",
    "appId": "org.kde.konsole",
    "appName": "konsole",
    "windowTitle": "Konsole"
  },
  "media": {
    "playerIdentity": "spotify",
    "trackTitle": "Bohemian Rhapsody",
    "trackArtist": "Queen",
    "trackAlbum": "A Night at the Opera",
    "trackArtUrl": "file:///path/to/art",
    "isPlaying": true
  }
}
```

说明：

- window 和 media 可以为 null
- 如果插件关闭窗口标题上传，windowTitle 字段会直接缺失（不是 null）

### 2. 读取最新记录（公开读）

- 路径: GET /report/latest
- 默认无鉴权
- 用途: 静态博客展示最新状态

返回示例：

```json
{
  "ok": true,
  "latest": {
    "requestId": "uuid",
    "receivedAt": 1711929600123,
    "payload": {
      "timestamp": 1711929600000,
      "event": "window-event",
      "window": {
        "windowId": "0x03a00007",
        "appId": "org.kde.konsole",
        "appName": "konsole"
      },
      "media": null
    }
  },
  "presence": {
    "isOnline": true,
    "status": "online",
    "offlineAfterSeconds": 300,
    "lastSeenAt": 1711929600123,
    "lastSeenAgeSeconds": 4
  }
}
```

缓存说明：

- latest 接口会返回 `ETag`
- 重复调用可带 `If-None-Match`，若数据未变更返回 `304 Not Modified`
- 默认返回 `Cache-Control: public, max-age=15, stale-while-revalidate=15`
- 默认离线阈值是 300 秒（5 分钟），超过该时间没有新上报则 `presence.status` 变为 `offline`

## 环境变量

参考模板: [.env.example](.env.example)

- REPORT_TOKEN: 必填，上传鉴权 token
- REPORT_PATH: 可选，上传路径，默认 /report
- REPORT_LATEST_PATH: 可选，默认 /report/latest
- REQUIRE_READ_TOKEN: 可选，默认 false
- PUBLIC_CACHE_SECONDS: 可选，默认 15
- OFFLINE_TIMEOUT_SECONDS: 可选，默认 300（5 分钟）
- RATE_LIMIT_PER_MINUTE: 可选，默认 120
- ALLOW_ORIGIN: 可选，支持 * 或单域名
- ALLOW_ORIGINS: 可选，多域白名单，逗号分隔
- PORT: Node 模式端口，默认 8787
- REPORT_OUTPUT_FILE: Node 模式输出文件

说明：

- REQUIRE_READ_TOKEN=false 时，博客可匿名读取 latest
- REQUIRE_READ_TOKEN=true 时，读取接口也需要 Bearer token
- CORS 建议在生产环境只放你的博客域名

## Node 模式

```bash
cd /home/palomiku/Github/process-reporter-cloud-function
cp .env.example .env
pnpm install
pnpm start
```

默认端点：

- POST http://127.0.0.1:8787/report
- GET  http://127.0.0.1:8787/report/latest

## Cloudflare Worker 模式

配置文件: [wrangler.toml](wrangler.toml)

```bash
cd /home/palomiku/Github/process-reporter-cloud-function
pnpm install
pnpm dlx wrangler login
pnpm dlx wrangler secret put REPORT_TOKEN
pnpm run worker:deploy
```

本地开发：

```bash
pnpm run worker:dev
```

该命令会先把 .env 同步到 .dev.vars（脚本见 [scripts/sync-dev-vars.mjs](scripts/sync-dev-vars.mjs)）。

## 静态博客调用示例

博客前端一般只调用读取接口，不调用上传接口。

```ts
async function fetchLatest() {
  const endpoint = "https://report.example.com/report/latest";
  const resp = await fetch(endpoint, {
    method: "GET",
    headers: { "Accept": "application/json" },
  });

  if (!resp.ok) {
    throw new Error(`fetch failed: ${resp.status}`);
  }

  const data = await resp.json();
  return {
    latest: data.latest,
    presence: data.presence,
  };
}
```

博客渲染在线状态示例：

```ts
function renderPresence(presence: {
  status: "online" | "offline";
  lastSeenAgeSeconds: number | null;
}) {
  if (!presence || presence.status === "offline") {
    return "离线";
  }

  return `在线（最近上报 ${presence.lastSeenAgeSeconds ?? 0}s 前）`;
}
```

结合 ETag 做缓存协商（减少重复流量）：

```ts
let latestEtag = "";

async function fetchLatestWithCache() {
  const endpoint = "https://report.example.com/report/latest";
  const resp = await fetch(endpoint, {
    method: "GET",
    headers: latestEtag ? { "If-None-Match": latestEtag } : {},
  });

  if (resp.status === 304) {
    return null;
  }

  if (!resp.ok) {
    throw new Error(`fetch failed: ${resp.status}`);
  }

  latestEtag = resp.headers.get("etag") || latestEtag;
  const data = await resp.json();
  return data.latest;
}
```

## 本地联调

### 1) 上传（需要 token）

```bash
curl -i -X POST "http://127.0.0.1:8787/report" \
  -H "Authorization: Bearer replace-with-strong-token" \
  -H "Content-Type: application/json" \
  -d '{
    "timestamp": 1711929600000,
    "event": "manual",
    "window": {
      "windowId": "0x123",
      "appId": "org.kde.konsole",
      "appName": "konsole"
    },
    "media": null
  }'
```

### 2) 读取最新（默认无需 token）

```bash
curl -i "http://127.0.0.1:8787/report/latest"
```

### 3) 重复读取（ETag 协商，命中时返回 304）

```bash
etag=$(curl -sI "http://127.0.0.1:8787/report/latest" | awk -F': ' 'tolower($1)=="etag"{print $2}' | tr -d '\r')
curl -i "http://127.0.0.1:8787/report/latest" -H "If-None-Match: ${etag}"
```

## 常见错误码

- 400 invalid_json
- 400 invalid_payload
- 401 invalid_token
- 404 not_found
- 405 method_not_allowed
- 413 payload_too_large
- 429 rate_limited
