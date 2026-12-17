> [← 返回文档目录](../README.md)

# 环境变量（`worker.js` / `relay-server.js`）

| 变量 | 读取位置 | 说明 |
|---|---|---|
| `RELAY_URL` | `worker.js` | 中继服务器地址，直连失败（525/521/522）时回退 |
| `RELAY_AUTH_TOKEN` | `worker.js` | 中继鉴权令牌，以 `X-Relay-Token` 头发送；需与中继的 `AUTH_TOKEN` 一致 |
| `PROXY_API_KEY` | `worker.js` | 代理认证密钥；配置后请求需带 `X-Proxy-Key` 头或 `?key=` 参数 |
| `RATE_LIMIT` | `worker.js` | 单 IP 每分钟请求上限，默认 `60` |
| `CF_API_TOKEN` | `worker.js` | Cloudflare API 令牌（自动更新用） |
| `CF_ACCOUNT_ID` | `worker.js` | Cloudflare 账户 ID（自动更新用） |
| `CF_SCRIPT_NAME` | `worker.js` | Worker 脚本名（自动更新用） |
| `PORT` | `relay-server.js` | 中继监听端口，默认 `3000` |
| `AUTH_TOKEN` | `relay-server.js` | 中继访问令牌，`?token=` 或 `X-Relay-Token` 头 |
| `RELAY_ALLOWED_ORIGIN` | `relay-server.js` | 中继 CORS 允许来源，默认 `*` |

`/health` 响应包含 `relayConfigured` 布尔字段，可用于验证 `RELAY_URL` 是否生效（不回显中继地址本身，避免泄露 VPS 信息）。

> `.env.example` 早期版本中的 `PROXY_AUTH_TOKEN`、`TARGET_ORIGIN`、`ALLOWED_ORIGINS`、
> `REQUEST_TIMEOUT`、`MAX_BODY_SIZE` 为通用模板占位，当前 `worker.js` / `relay-server.js`
> 均未读取，示例文件已按实际读取的变量同步修正。
