/* Cloudflare Worker：HLS 分片代理
 * 部署：https://dash.cloudflare.com → Workers & Pages → Create Worker → 粘贴本文件 → Deploy
 * 用法：https://<你的worker>.workers.dev/?url=<encodeURIComponent(原始地址)>
 * 特性：透传 Range（支持多路并发）、跨域、m3u8 缓存 5 分钟
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Range, Content-Type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
  'Access-Control-Max-Age': '86400',
};

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const target = u.searchParams.get('url');
    if (!target || !/^https?:\/\//i.test(target)) {
      return new Response('bad url', { status: 400, headers: CORS });
    }

    const range = req.headers.get('Range');
    const upHeaders = new Headers({ 'User-Agent': UA });
    if (range) upHeaders.set('Range', range);

    // 只有 m3u8 走缓存（体积小、重复命中高）；分片按 Range 原样透传，不缓存
    const isPlaylist = /\.m3u8(\?|$)/i.test(target);
    const cache = caches.default;
    let res;

    if (isPlaylist && !range) {
      const cacheKey = new Request(target, { method: 'GET' });
      res = await cache.match(cacheKey);
      if (!res) {
        const orig = await fetch(target, { headers: upHeaders, redirect: 'follow' });
        res = new Response(orig.body, {
          status: orig.status,
          headers: new Headers(orig.headers),
        });
        res.headers.set('Cache-Control', 'public, max-age=300');
        if (orig.ok) ctx.waitUntil(cache.put(cacheKey, res.clone()));
      }
    } else {
      res = await fetch(target, { headers: upHeaders, redirect: 'follow' });
    }

    const h = new Headers(res.headers);
    h.delete('set-cookie');
    h.delete('content-security-policy');
    h.set('Access-Control-Allow-Origin', '*');
    h.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    if (!h.has('Accept-Ranges')) h.set('Accept-Ranges', 'bytes');

    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  },
};
