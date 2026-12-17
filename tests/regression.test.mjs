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

function load() {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, AbortController, URL, URLSearchParams,
    TextEncoder, Headers, Request, Response, FormData, Blob, Map, Set, Date, Math, JSON,
    Promise, Uint8Array,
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

test("认证 ?key= 参数不转发给目标网站", async () => {
  const c = load();
  const target = "https://example.com/page";
  let seenUrl = null;
  c.proxyRequest = (u) => { seenUrl = u; return Promise.resolve(new Response("ok")); };
  await workerFetch(c, `https://proxy.example/proxy/${c.encodeUrl(target)}?key=SECRET&a=1`);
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
  await c.relayFetch("https://example.com/", new Request("https://p.example/x"),
    "https://relay.example/fetch?url=");
  assert.ok(usedSignal);
});

test("配置了 RELAY_AUTH_TOKEN 时向中继发送令牌", async () => {
  const c = load();
  let headers = null;
  c.fetch = (_u, opts) => { headers = opts.headers; return Promise.resolve(new Response("ok")); };
  await c.relayFetch("https://example.com/", new Request("https://p.example/x"),
    "https://relay.example/fetch?url=", { RELAY_AUTH_TOKEN: "relay-secret" });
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
