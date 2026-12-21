/**
 * 审查回归用例：node --test tests/regression.test.mjs
 * 用 vm 加载 worker.js（ESM 默认导出改写为赋值）并注入 Cloudflare 运行时 mock，
 * 不需要真实的 Workers 环境。
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const ROOT = new URL("../", import.meta.url);
const CODE = fs.readFileSync(new URL("worker.js", ROOT), "utf8")
  .replace(/^export default \{/m, "globalThis.__worker = {");
const PKG = JSON.parse(fs.readFileSync(new URL("package.json", ROOT), "utf8"));

function load(opts = {}) {
  // 受控定时器：可手动推进，验证超时逻辑而不真的等待数秒
  const timers = opts.controlledTimers ? new Map() : null;
  let seq = 0;
  const setT = timers
    ? (fn) => { const id = ++seq; timers.set(id, fn); return id; }
    : setTimeout;
  const clearT = timers ? (id) => timers.delete(id) : clearTimeout;
  const ctx = vm.createContext({
    console, setTimeout: setT, clearTimeout: clearT, AbortController, URL, URLSearchParams,
    TextEncoder, Headers, Request, Response, FormData, Blob, Map, Set, Date, Math, JSON,
    Promise, Uint8Array, ReadableStream,
    crypto: {
      subtle: { digest: async () => new ArrayBuffer(32) },
      getRandomValues: (a) => crypto.randomFillSync(a),
    },
    caches: { default: {
      match: async () => null,
      put: async () => {},
    } },
    HTMLRewriter: class { on() { return this; } transform(r) { return r; } },
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    fetch: () => Promise.reject(new Error("network disabled in tests")),
  });
  vm.runInContext(CODE, ctx, { filename: "worker.js" });
  ctx.get = (name) => vm.runInContext(name, ctx);
  ctx.fireTimers = () => { for (const fn of [...(timers ? timers.values() : [])]) fn(); };
  ctx.timerCount = () => (timers ? timers.size : 0);
  return ctx;
}

const workerFetch = (c, url, env = {}) =>
  c.__worker.fetch(new Request(url), env, { waitUntil() {} });

test("CSP 与注入脚本使用匹配的 nonce，且 script-src 无非法 token", () => {
  const c = load();
  const csp = c.get("PROXY_CSP");
  assert.ok(!/'self'\*/.test(csp), "'self'* 不是合法 CSP source-expression");
  assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp));
  assert.match(c.get("buildProxyCsp")("abc123"), /'nonce-abc123'/);
  assert.match(c.getInjectedScript("https://example.com/", "abc123"), /<script nonce="abc123">/);
});

test("代理 HTML 响应的 CSP nonce 与注入脚本一致", async () => {
  const c = load();
  c.fetch = () => Promise.resolve(new Response("<html><body>hi</body></html>", {
    status: 200, headers: { "Content-Type": "text/html" },
  }));
  const res = await workerFetch(c, "https://proxy.example/proxy/" + c.encodeUrl("https://example.com/"));
  const csp = res.headers.get("Content-Security-Policy");
  const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
  assert.ok(nonce, "响应 CSP 应带 nonce");
  const html = await res.text();
  assert.ok(html.includes(`<script nonce="${nonce}">`), "注入脚本必须使用同一 nonce");
});

test("IPv6 内网/回环/mapped 地址不通过 SSRF 校验", () => {
  const c = load();
  for (const u of [
    "http://[fc00::1]/", "http://[fd00::1]/", "http://[fe80::1]/",
    "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[ff02::1]/",
    "http://127.0.0.1/", "http://169.254.169.254/",
  ]) {
    assert.equal(c.validateRelayUrl(u), false, `${u} 不应被放行`);
  }
  assert.equal(c.validateRelayUrl("https://example.com/"), true);
  assert.equal(c.validateRelayUrl("http://[2606:4700::1111]/"), true);
});

test("保留/基准测试地址段不通过 SSRF 校验，公网边界不被误拦", () => {
  const c = load();
  for (const u of [
    "http://100.64.0.1/", "http://100.127.255.254/",
    "http://192.0.0.1/", "http://192.0.2.1/",
    "http://198.18.0.1/", "http://198.51.100.1/",
    "http://203.0.113.1/", "http://224.0.0.1/", "http://240.0.0.1/",
    "http://255.255.255.255/",
  ]) {
    assert.equal(c.validateRelayUrl(u), false, `${u} 不应被放行`);
  }
  for (const u of [
    "http://100.63.255.254/", "http://100.128.0.1/",
    "http://192.0.3.1/", "http://198.51.101.1/", "http://203.0.114.1/",
    "http://223.255.255.255/", "https://example.com/",
  ]) {
    assert.equal(c.validateRelayUrl(u), true, `${u} 不应被误拦`);
  }
});

test("认证 ?key= 参数不转发给目标网站", async () => {
  const c = load();
  const target = "https://example.com/page";
  let seenUrl = null;
  c.proxyRequest = (u) => { seenUrl = u; return Promise.resolve(new Response("ok")); };
  await workerFetch(c, `https://proxy.example/proxy/${c.encodeUrl(target)}?key=SECRET&a=1`,
    { PROXY_API_KEY: "SECRET" });
  assert.ok(seenUrl.includes("a=1"));
  assert.ok(!new URL(seenUrl).searchParams.has("key"));
});

test("relayFetch 带超时 signal", async () => {
  const c = load();
  let usedSignal = false;
  c.fetch = (_u, opts) => {
    usedSignal = !!(opts && opts.signal);
    return Promise.resolve(new Response("ok"));
  };
  const res = await c.relayFetch("https://example.com/", new Request("https://p.example/x"),
    "https://relay.example/fetch?url=");
  await res.text();
  assert.ok(usedSignal);
});

test("配置了 RELAY_AUTH_TOKEN 时向中继发送令牌", async () => {
  const c = load();
  let headers = null;
  c.fetch = (_u, opts) => { headers = opts.headers; return Promise.resolve(new Response("ok")); };
  const res = await c.relayFetch("https://example.com/", new Request("https://p.example/x"),
    "https://relay.example/fetch?url=", { RELAY_AUTH_TOKEN: "relay-secret" });
  await res.text();
  assert.equal(headers["X-Relay-Token"], "relay-secret");
});

test("版本号与 package.json 一致，/health 回显中继配置状态", async () => {
  const c = load();
  assert.equal(c.get("CONFIG").VERSION.replace(/^v/, ""), PKG.version);
  const res = await workerFetch(c, "https://proxy.example/health", { RELAY_URL: "https://r.example/fetch?url=" });
  const body = await res.json();
  assert.equal(body.relayConfigured, true);
  assert.ok(!JSON.stringify(body).includes("https://r.example"), "不应回显中继地址");
});

// ---------------- AI 评审意见回归 ----------------

test("script-src 指令本身必须含注入脚本用的 nonce", () => {
  const c = load();
  const csp = c.get("buildProxyCsp")("abc123");
  const scriptSrc = csp.split(";").map(s => s.trim()).find(s => s.startsWith("script-src"));
  assert.ok(scriptSrc, "CSP 必须有 script-src 指令");
  assert.match(scriptSrc, /'nonce-abc123'/, "nonce 不能只放在 default-src 等其它指令");
  assert.match(c.getInjectedScript("https://example.com/", "abc123"), /<script nonce="abc123">/);
});

test("缩写的非全局 IPv6 地址被拒绝", () => {
  const c = load();
  for (const u of ["http://[2::1]/", "http://[3::1]/", "http://[1fff::1]/", "http://[4000::1]/"]) {
    assert.equal(c.validateRelayUrl(u), false, `${u} 不在 2000::/3`);
  }
  assert.equal(c.validateRelayUrl("http://[2000::1]/"), true);
  assert.equal(c.validateRelayUrl("http://[3fff::1]/"), true);
});

test("directFetch 逐跳校验重定向目标", async () => {
  const c = load();
  const calls = [];
  c.fetch = (u, opts) => {
    calls.push(u);
    assert.equal(opts.redirect, "manual", "必须禁用自动重定向");
    if (calls.length === 1) {
      return Promise.resolve(new Response(null, {
        status: 302, headers: { Location: "http://127.0.0.1/admin" },
      }));
    }
    return Promise.resolve(new Response("ok", { status: 200 }));
  };
  const res = await c.directFetch("https://example.com/", new Request("https://p.example/x"));
  assert.equal(res.status, 403, "重定向到内网地址必须被拦截");
  assert.equal(calls.length, 1, "不能继续请求内网重定向目标");
});

test("307 重定向逐跳跟随不会复用已消费的请求体", async () => {
  const c = load();
  const calls = [];
  c.fetch = async (u, opts) => {
    // 模拟真实 fetch：构造 Request 时锁定并消费 body 流
    let bodyText = null;
    let bodyError = "";
    if (opts.body) {
      try { bodyText = await new Response(opts.body).text(); }
      catch (e) { bodyError = String(e); }
    }
    calls.push({ u, method: opts.method, bodyText, bodyError });
    if (calls.length === 1) {
      return new Response(null, {
        status: 307, headers: { Location: "https://example.com/next" },
      });
    }
    return new Response("ok", { status: 200 });
  };
  const req = new Request("https://p.example/x", { method: "POST", body: "payload=123" });
  const res = await c.directFetch("https://example.com/", req);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2, "应跟随一跳重定向");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[1].method, "POST", "307 必须保持原始方法");
  assert.equal(calls[1].bodyError, "", `第二跳不应复用已锁定的 body: ${calls[1].bodyError}`);
  assert.equal(calls[1].bodyText, "payload=123", "307 必须完整重发请求体");
});

test("directFetch 在 301/302 重定向后把 POST 改为 GET", async () => {
  const c = load();
  const calls = [];
  c.fetch = (u, opts) => {
    // directFetch 会在跳转间修改同一个 opts 对象，这里保存快照
    calls.push({ u, method: opts.method, body: opts.body, redirect: opts.redirect });
    if (calls.length === 1) {
      return Promise.resolve(new Response(null, {
        status: 302, headers: { Location: "https://example.com/next" },
      }));
    }
    return Promise.resolve(new Response("ok", { status: 200 }));
  };
  const req = new Request("https://p.example/x", { method: "POST", body: "payload" });
  const res = await c.directFetch("https://example.com/", req);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[1].method, "GET", "301/302 后不应继续用 POST");
  assert.equal(calls[1].body, undefined, "重定向后必须丢弃请求体");
});

test("processResponse 把同一 nonce 传给 rewriteHtml", async () => {
  const c = load();
  const res = await c.processResponse(
    new Response("<html><body>hi</body></html>", {
      status: 200, headers: { "Content-Type": "text/html" },
    }), "https://example.com/", "n0nce");
  const html = await res.text();
  assert.ok(html.includes('<script nonce="n0nce">'), "注入脚本必须匹配 CSP nonce");
});

test("启用了中继令牌时拒绝明文 HTTP 中继地址", async () => {
  const c = load();
  const res = await c.relayFetch("https://example.com/", new Request("https://p.example/x"),
    "http://relay.example/fetch?url=", { RELAY_AUTH_TOKEN: "secret" });
  assert.equal(res.status, 403);
});

test("自动更新上传的 bindings 保留 RELAY_AUTH_TOKEN", () => {
  assert.match(CODE, /name:\s*'RELAY_AUTH_TOKEN',\s*type:\s*'inherit'/);
});

test("未启用认证时目标自带的 key 参数应被转发", async () => {
  const c = load();
  const target = "https://example.com/page";
  let seenUrl = null;
  c.proxyRequest = (u) => { seenUrl = u; return Promise.resolve(new Response("ok")); };
  await workerFetch(c, `https://proxy.example/proxy/${c.encodeUrl(target)}?key=abc&a=1`);
  assert.equal(new URL(seenUrl).searchParams.get("key"), "abc");
});

test("认证由头提供时目标自带的 key 参数应被转发", async () => {
  const c = load();
  const target = "https://example.com/page";
  let seenUrl = null;
  c.proxyRequest = (u) => { seenUrl = u; return Promise.resolve(new Response("ok")); };
  const req = new Request(`https://proxy.example/proxy/${c.encodeUrl(target)}?key=abc&a=1`);
  req.headers.set("X-Proxy-Key", "SECRET");
  await c.__worker.fetch(req, { PROXY_API_KEY: "SECRET" }, { waitUntil() {} });
  assert.equal(new URL(seenUrl).searchParams.get("key"), "abc");
});

test("超时定时器会主动中止停滞的中继请求", async () => {
  const c = load({ controlledTimers: true });
  let aborted = false;
  c.fetch = (_u, opts) => new Promise((_resolve, reject) => {
    opts.signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); });
  });
  const p = c.relayFetch("https://example.com/", new Request("https://p.example/x"),
    "https://relay.example/fetch?url=");
  assert.equal(c.timerCount(), 1, "必须安排一个超时定时器");
  c.fireTimers();
  await assert.rejects(p, /aborted/);
  assert.equal(aborted, true, "受控定时器推进后必须触发 abort");
  assert.equal(c.timerCount(), 0);
});

test("中继响应体读完前不清除超时定时器", async () => {
  const c = load({ controlledTimers: true });
  c.fetch = () => Promise.resolve(new Response("stream-body", { status: 200 }));
  const res = await c.relayFetch("https://example.com/", new Request("https://p.example/x"),
    "https://relay.example/fetch?url=");
  assert.equal(c.timerCount(), 1, "只拿到响应头时不能清除定时器");
  await res.text();
  assert.equal(c.timerCount(), 0, "响应体完成后才释放定时器");
});

test("CI 会运行回归测试", () => {
  const ci = fs.readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(ci, /node --test tests\/regression\.test\.mjs/);
});
