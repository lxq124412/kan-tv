/* 看电视 - Oracle Cloud 分片中转代理服务器（精简版）
 * 只做 /api/seg 分片代理，不包含列表/详情/登录等功能
 * 启动：node proxy-server.js  （PORT 环境变量可改端口，默认 8000）
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');

const PORT = parseInt(process.env.PORT || '8000', 10);
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const MIME = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts':   'video/mp2t',
  '.mp4':  'video/mp4',
  '.key':  'application/octet-stream',
};

function proxyBinary(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const headers = { 'User-Agent': USER_AGENT };
    if (opts.referer) headers['Referer'] = opts.referer;
    if (opts.range) headers['Range'] = opts.range;
    const req = lib.get(url, { headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return proxyBinary(next, opts).then(resolve, reject);
      }
      resolve(res);
    });
    req.on('error', reject);
    req.setTimeout(opts.timeoutMs || 30000, () => req.destroy(new Error('timeout')));
  });
}

// 分片内存缓存（LRU）
const SEG_CACHE_MAX = 200;
const SEG_CACHE_SIZE_LIMIT = 100 * 1024 * 1024; // 100MB
const segCache = new Map();
let segCacheTotal = 0;
function cacheGet(url) {
  const v = segCache.get(url);
  if (!v) return null;
  segCache.delete(url);
  segCache.set(url, v);
  return v;
}
function cachePut(url, buf) {
  const old = segCache.get(url);
  if (old) segCacheTotal -= old.buf.length;
  segCache.set(url, { buf, ts: Date.now() });
  segCacheTotal += buf.length;
  while (segCache.size > SEG_CACHE_MAX || segCacheTotal > SEG_CACHE_SIZE_LIMIT) {
    const [k, v] = segCache.entries().next().value;
    segCache.delete(k);
    segCacheTotal -= v.buf.length;
  }
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, 'http://localhost');
  const p = parsed.pathname;
  const qs = parsed.searchParams;

  // CORS 头（前端跨域调用需要）
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Range',
    'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders);
    return res.end();
  }

  if (p === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders });
    return res.end(JSON.stringify({ ok: true, cacheSize: segCache.size, cacheBytes: segCacheTotal }));
  }

  if (p !== '/api/seg') {
    res.writeHead(404, corsHeaders);
    return res.end('Not Found');
  }

  const url = qs.get('url');
  if (!url || !/^https?:\/\//.test(url)) {
    res.writeHead(400, corsHeaders);
    return res.end('missing or bad url');
  }

  const ext = (() => { try { return new URL(url).pathname.toLowerCase().match(/\.[^.]+$/)?.[0] || ''; } catch (e) { return ''; } })();

  // m3u8 清单：重写所有分片路径为代理路径
  if (ext === '.m3u8') {
    try {
      const upstream = await proxyBinary(url);
      let body = '';
      upstream.setEncoding('utf8');
      upstream.on('data', (c) => { body += c; });
      upstream.on('end', () => {
        const base = url.slice(0, url.lastIndexOf('/') + 1);
        const rewritten = body.split('\n').map((line) => {
          const t = line.trim();
          if (!t) return line;
          if (/^#EXT-X-KEY/i.test(t)) {
            return line.replace(/URI="([^"]+)"/, (m, u) => {
              const abs = /^https?:\/\//i.test(u) ? u : new URL(u, base).toString();
              return 'URI="/api/seg?url=' + encodeURIComponent(abs) + '"';
            });
          }
          if (t.startsWith('#')) return line;
          if (/^https?:\/\//i.test(t)) {
            return '/api/seg?url=' + encodeURIComponent(t);
          }
          const abs = new URL(t, base).toString();
          return '/api/seg?url=' + encodeURIComponent(abs);
        }).join('\n');
        res.writeHead(upstream.statusCode, {
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Content-Length': Buffer.byteLength(rewritten),
          ...corsHeaders,
        });
        res.end(rewritten);
      });
      upstream.on('error', () => { res.writeHead(502, corsHeaders); res.end('upstream m3u8 error'); });
    } catch (e) { res.writeHead(502, corsHeaders); res.end('proxy m3u8 error: ' + e.message); }
    return;
  }

  // 分片文件：带 Range 时透传流式返回
  const range = req.headers.range;
  try {
    if (range) {
      const upstream = await proxyBinary(url, { range });
      if (res.writableEnded || res.destroyed) { try { upstream.destroy(); } catch (e) {} return; }
      const headers = {
        'Content-Type': MIME[ext] || upstream.headers['content-type'] || 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=3600',
        ...corsHeaders,
      };
      if (upstream.headers['content-length']) headers['Content-Length'] = upstream.headers['content-length'];
      if (upstream.headers['content-range']) headers['Content-Range'] = upstream.headers['content-range'];
      res.writeHead(upstream.statusCode, headers);
      upstream.pipe(res);
      const kill = () => { try { upstream.destroy(); } catch (e) {} };
      res.on('close', kill);
      res.on('finish', kill);
      return;
    }

    // 无 Range：整片下载 + 缓存
    const cached = cacheGet(url);
    if (cached) {
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': cached.buf.length,
        'Cache-Control': 'public, max-age=7200',
        ...corsHeaders,
      });
      return res.end(cached.buf);
    }
    const upstream = await proxyBinary(url);
    const kill = () => { try { upstream.destroy(); } catch (e) {} };
    res.on('close', kill);
    const chunks = [];
    upstream.on('data', (c) => chunks.push(c));
    upstream.on('end', () => {
      if (res.writableEnded || res.destroyed) return;
      const buf = Buffer.concat(chunks);
      if (upstream.statusCode === 200 && buf.length > 0) cachePut(url, buf);
      res.writeHead(upstream.statusCode, {
        'Content-Type': MIME[ext] || upstream.headers['content-type'] || 'application/octet-stream',
        'Content-Length': buf.length,
        'Cache-Control': 'public, max-age=7200',
        ...corsHeaders,
      });
      res.end(buf);
    });
    upstream.on('error', () => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(502, corsHeaders); res.end('upstream seg error');
    });
  } catch (e) {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(502, corsHeaders); res.end('proxy seg error: ' + e.message);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Segment proxy running on port ${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/api/health`);
});
