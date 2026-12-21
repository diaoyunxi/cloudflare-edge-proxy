/**
 * Relay Server — 中继服务器
 *
 * 部署在 VPS 上，为 Cloudflare Worker 提供中继服务。
 * 当 GitHub、Google 等网站封锁 Cloudflare Worker IP 时，
 * Worker 可通过此服务器中继获取内容。
 *
 * 部署方法：
 *   node relay-server.js
 *
 * 然后在 Cloudflare Worker 的环境变量中设置：
 *   RELAY_URL = http://your-vps-ip:3000/fetch?url=
 *
 * 可选环境变量：
 *   PORT - 监听端口（默认 3000）
 *   AUTH_TOKEN - 访问令牌（防止被滥用，如设置为 abc123，
 *                则请求需携带 ?token=abc123 或 X-Relay-Token 头）
 */

const http = require('http');
const https = require('https');
const url = require('url');
const dns = require('dns').promises;
const net = require('net');

// ==================== 配置常量 ====================

/** 默认监听端口 */
const DEFAULT_PORT = 3000;

/** 代理请求超时时间（毫秒） */
const PROXY_TIMEOUT_MS = 15000;

/** 最大请求体大小（10 MB），防止 DoS（CWE-770） */
const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

/** 最大重定向次数 */
const MAX_REDIRECTS = 5;

/** 307/308 状态码，重定向时需保持原始请求方法 */
const REDIRECT_PRESERVE_METHOD_CODES = [307, 308];

/** 所有重定向状态码 */
const REDIRECT_STATUS_CODES = [301, 302, 303, 307, 308];

// ==================== 真实浏览器请求头 ====================

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'Accept-Encoding': 'gzip, deflate, br',
  'Cache-Control': 'no-cache',
  'Pragma': 'no-cache',
  'sec-ch-ua': '"Google Chrome";v="125", "Chromium";v="125", "Not.A/Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
  'upgrade-insecure-requests': '1',
};

// ==================== 运行时配置 ====================

const PORT = process.env.PORT || DEFAULT_PORT;
const AUTH_TOKEN = process.env.AUTH_TOKEN || '';

// ==================== 工具函数 ====================

/**
 * 判断是否为需要保持请求方法的重定向状态码
 * @param {number} statusCode - HTTP 状态码
 * @returns {boolean}
 */
function shouldPreserveMethod(statusCode) {
  return REDIRECT_PRESERVE_METHOD_CODES.includes(statusCode);
}

/** 判定 IPv4 地址是否属于内网/保留段。 */
function isPrivateIPv4(address) {
  const parts = address.split('.').map(Number);
  // 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 127.0.0.0/8,
  // 169.254.0.0/16, 0.0.0.0/8, 100.64.0.0/10 (CGNAT)
  return (
    parts[0] === 10 ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168) ||
    parts[0] === 127 ||
    (parts[0] === 169 && parts[1] === 254) ||
    parts[0] === 0 ||
    (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
    (parts[0] === 192 && parts[1] === 0 && (parts[2] === 0 || parts[2] === 2)) ||
    (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) ||
    (parts[0] === 198 && parts[1] === 51 && parts[2] === 100) ||
    (parts[0] === 203 && parts[1] === 0 && parts[2] === 113) ||
    parts[0] >= 224
  );
}

/**
 * 把 IPv4-mapped IPv6 地址还原成 IPv4 文本。
 * 支持 "::ffff:127.0.0.1" 与 "::ffff:7f00:1" 两种写法；否则返回 null。
 * 这类地址在内核里会直接连到对应的 IPv4 地址，必须按 IPv4 规则判定，
 * 否则 "::ffff:169.254.169.254" 之类的写法可绕过 SSRF 检查 (CWE-918)。
 */
function ipv4FromMapped(address) {
  const dotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(address);
  if (dotted) {
    return dotted.slice(1).join('.');
  }
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return null;
}

// ==================== 主服务器 ====================

const server = http.createServer(async (req, res) => {
  const parsedUrl = url.parse(req.url, true);

  // CORS 头（支持 GET/HEAD/OPTIONS，与实际代理能力一致）
  // CORS: 允许通过 RELAY_ALLOWED_ORIGIN 环境变量限制来源，默认 * 仅适用于无凭据场景
  const ALLOWED_ORIGIN = process.env.RELAY_ALLOWED_ORIGIN || '*';
  const corsHeaders = {
    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Original-URL, X-Relay-Token, X-Original-Method',
    // 安全响应头 — 防止 MIME 嗅探、点击劫持、referrer 泄露
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  };

  // 处理 OPTIONS 预检
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  // 健康检查
  if (parsedUrl.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders });
    res.end(JSON.stringify({ status: 'OK', service: 'relay-server' }));
    return;
  }

  // 鉴权检查
  if (AUTH_TOKEN) {
    const token = parsedUrl.query.token || req.headers['x-relay-token'];
    if (token !== AUTH_TOKEN) {
      res.writeHead(403, { 'Content-Type': 'text/plain', ...corsHeaders });
      res.end('Forbidden: invalid token');
      return;
    }
  }

  // 中继获取
  if (parsedUrl.pathname === '/fetch') {
    const targetUrl = parsedUrl.query.url;

    if (!targetUrl) {
      res.writeHead(400, { 'Content-Type': 'text/plain', ...corsHeaders });
      res.end('Missing url parameter');
      return;
    }

    // URL 长度限制：防止超长 URL 导致的 DoS (CWE-400)
    if (targetUrl.length > 8192) {
      res.writeHead(413, { 'Content-Type': 'text/plain', ...corsHeaders });
      res.end('URL too long (max 8192 characters)');
      return;
    }

    let target;
    try {
      target = new URL(targetUrl);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain', ...corsHeaders });
      res.end('Invalid URL');
      return;
    }

    if (!['http:', 'https:'].includes(target.protocol)) {
      res.writeHead(403, { 'Content-Type': 'text/plain', ...corsHeaders });
      res.end('Unsupported protocol');
      return;
    }

    // SSRF 防护：禁止访问内网/私有 IP 地址 (CWE-918)
    const blockedHosts = [
      'localhost', '127.0.0.1', '::1', '0.0.0.0',
      '169.254.169.254', // AWS/GCP/Azure metadata service
      'metadata.google.internal',
      'metadata.internal',
    ];
    if (blockedHosts.includes(target.hostname)) {
      res.writeHead(403, { 'Content-Type': 'text/plain', ...corsHeaders });
      res.end('Access to internal addresses is forbidden');
      return;
    }
    // DNS 解析后校验：防止通过域名指向内网 IP 绕过
    // 修复 TOCTOU (CWE-367)：保存首次解析的 IP，后续请求直接使用该 IP，
    // 防止攻击者通过 DNS rebinding 在检查与请求之间切换解析结果绕过 SSRF 防护。
    let resolvedIp = null;
    let resolvedFamily = 4;
    try {
      // URL.hostname 对 IPv6 字面量会带方括号（如 "[::1]"），而 dns.lookup
      // 不认方括号，会直接 ENOTFOUND，导致所有 IPv6 目标被误拒。去掉方括号
      // 的同时必须补上 IPv4-mapped IPv6 判定，否则 "::ffff:127.0.0.1" 会
      // 被现有 IPv6 规则当成公网地址放行。
      const lookupHost = target.hostname.replace(/^\[|\]$/g, '');
      const addrs = await dns.lookup(lookupHost, { all: true });
      const isPrivate = addrs.some(({ address }) => {
        if (net.isIPv4(address)) {
          return isPrivateIPv4(address);
        }
        // IPv6: block loopback, link-local, unique-local, multicast
        if (net.isIPv6(address)) {
          const mapped = ipv4FromMapped(address);
          if (mapped) return isPrivateIPv4(mapped);
          return (
            address === '::1' ||
            address.startsWith('fe80') ||
            address.startsWith('fc') ||
            address.startsWith('fd') ||
            address.startsWith('ff')
          );
        }
        return false;
      });
      if (isPrivate) {
        res.writeHead(403, { 'Content-Type': 'text/plain', ...corsHeaders });
        res.end('Access to private network addresses is forbidden');
        return;
      }
      // 保存首个解析到的安全 IP，用于后续请求（防止 DNS rebinding TOCTOU）
      if (addrs.length > 0) {
        resolvedIp = addrs[0].address;
        resolvedFamily = addrs[0].family || (net.isIPv6(addrs[0].address) ? 6 : 4);
      }
    } catch (dnsErr) {
      res.writeHead(403, { 'Content-Type': 'text/plain', ...corsHeaders });
      res.end('DNS resolution failed');
      return;
    }

    // 透传原始请求方法（由 Worker 通过 X-Original-Method 头传递）
    const originalMethod = req.headers['x-original-method'] || 'GET';
    const needsBody = !['GET', 'HEAD'].includes(originalMethod);

    // 构造完整的浏览器请求头
    const headers = { ...BROWSER_HEADERS };
    headers['Referer'] = target.origin + '/';
    headers['Host'] = target.host;

    // 非默认 GET 方法时，透传 Content-Type
    if (needsBody) {
      const reqContentType = req.headers['content-type'];
      if (reqContentType) {
        headers['Content-Type'] = reqContentType;
      }
    }

    // 缓冲请求体（需要 body 的方法先收集完整 body，防止重定向时流已消耗）
    // 安全修复：添加请求体大小限制，防止 DoS（CWE-770）
    let bodyBuffer = Buffer.alloc(0);
    if (needsBody) {
      const bodyResult = await new Promise((resolve) => {
        const chunks = [];
        let totalSize = 0;
        req.on('data', (chunk) => {
          totalSize += chunk.length;
          if (totalSize > MAX_REQUEST_BODY_BYTES) {
            req.destroy();
            resolve({ error: true });
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => resolve({ data: Buffer.concat(chunks) }));
        req.on('error', () => resolve({ data: Buffer.alloc(0) }));
      });
      if (bodyResult.error) {
        res.writeHead(413, { 'Content-Type': 'text/plain', ...corsHeaders });
        res.end(`Request body too large (max ${MAX_REQUEST_BODY_BYTES / 1024 / 1024} MB)`);
        return;
      }
      bodyBuffer = bodyResult.data;
    }

    const lib = target.protocol === 'https:' ? https : http;

    // 使用已解析的 IP 地址直接连接，防止第二次 DNS 查询被 DNS rebinding 利用 (CWE-367)
    const options = {
      hostname: resolvedIp || target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: originalMethod,
      headers: headers,
      family: resolvedFamily,
      // TLS: 仍然按原始 hostname 校验证书（而非 IP），保证 HTTPS 证书链验证正确
      servername: target.hostname,
    };

    const proxyReq = lib.request(options, (proxyRes) => {
      // 如果是重定向，跟随重定向
      if (REDIRECT_STATUS_CODES.includes(proxyRes.statusCode) && proxyRes.headers.location) {
        const redirectUrl = new URL(proxyRes.headers.location, targetUrl).href;
        const redirectCount = parseInt(parsedUrl.query._redirect || '0');

        if (redirectCount >= MAX_REDIRECTS) {
          // 【严重缺陷 3.6 修复】超过最大重定向次数，终止循环并返回 508
          res.writeHead(508, { 'Content-Type': 'text/plain', ...corsHeaders });
          res.end('Loop Detected');
          return;
        }

        // 消耗 proxyRes 响应体（重定向响应体通常为空，但仍需消费）
        proxyRes.resume();

        // 【锦上添花修复】307/308 重定向保持原始请求方法
        const redirectMethod = shouldPreserveMethod(proxyRes.statusCode) ? originalMethod : 'GET';

        const redirectPath = `/fetch?url=${encodeURIComponent(redirectUrl)}&_redirect=${redirectCount + 1}`;
        // 透传本次重定向应使用的方法（301/302/303 时为 GET，307/308 时保持
        // 原始方法）。否则内部重入 /fetch 会按 X-Original-Method 继续以原始
        // POST 请求重定向目标，违反 302/303 应转为 GET 的 HTTP 语义。
        const redirectHeaders = {
          'Content-Type': req.headers['content-type'] || 'application/octet-stream',
          'X-Original-Method': redirectMethod,
        };
        // 安全修复：通过请求头传递 token，避免 token 出现在 URL 查询参数中（CWE-598）
        if (AUTH_TOKEN) {
          redirectHeaders['X-Relay-Token'] = AUTH_TOKEN;
        }
        const redirectReq = http.request({
          hostname: 'localhost',
          port: PORT,
          path: redirectPath,
          method: redirectMethod,
          headers: redirectHeaders,
        }, (redirectRes) => {
          const respHeaders = { ...redirectRes.headers, ...corsHeaders };
          delete respHeaders['content-length'];
          delete respHeaders['transfer-encoding'];
          delete respHeaders['content-encoding'];
          res.writeHead(redirectRes.statusCode, respHeaders);
          redirectRes.pipe(res);
        });
        redirectReq.on('error', () => {
          res.writeHead(502, { 'Content-Type': 'text/plain', ...corsHeaders });
          res.end('Bad Gateway');
        });

        // 307/308 且有 body 时，从缓冲区写入
        if (shouldPreserveMethod(proxyRes.statusCode) && bodyBuffer.length > 0) {
          redirectReq.write(bodyBuffer);
        }
        redirectReq.end();
        return;
      }

      const respHeaders = { ...proxyRes.headers, ...corsHeaders };
      delete respHeaders['content-length'];
      delete respHeaders['transfer-encoding'];
      delete respHeaders['content-encoding'];

      res.writeHead(proxyRes.statusCode, respHeaders);
      proxyRes.pipe(res);
    });

    // 【严重缺陷 3.4 修复】添加请求超时控制
    proxyReq.setTimeout(PROXY_TIMEOUT_MS, () => {
      proxyReq.destroy();
      if (!res.headersSent) {
        res.writeHead(504, { 'Content-Type': 'text/plain', ...corsHeaders });
        res.end('Gateway Timeout');
      }
    });

    // 【严重缺陷 3.5 修复】错误信息脱敏，不暴露内部细节
    proxyReq.on('error', (err) => {
      console.error('Proxy fetch failed:', err.message);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain', ...corsHeaders });
        res.end('Bad Gateway');
      }
    });

    // 【严重缺陷 3.2 修复】非 GET/HEAD 时从缓冲区写入请求体
    if (needsBody && bodyBuffer.length > 0) {
      proxyReq.write(bodyBuffer);
    }
    proxyReq.end();
    return;
  }

  // 404
  res.writeHead(404, { 'Content-Type': 'text/plain', ...corsHeaders });
  res.end('Not Found');
});

server.listen(PORT, () => {
  console.log(`中继服务器已启动，端口: ${PORT}`);
  console.log(`使用方法: http://localhost:${PORT}/fetch?url=<目标网址>`);
  // 【严重缺陷 3.1 修复】AUTH_TOKEN 脱敏，不打印明文
  if (AUTH_TOKEN) {
    console.log('已启用鉴权，令牌: ***');
  }
});