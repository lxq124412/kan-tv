/* 零依赖 Node 服务器：静态托管 + /api 多源聚合代理
 * 启动：node server.js  （PORT 环境变量可改端口，默认 8000）
 * 新增特性：type_id 自动发现 / 批量补封面 / m3u8+ts 分片代理
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

// ===== 访问控制（登录）=====
// 凭据只从环境变量读取，不写死在源码中：
//   SITE_SECRET  签名密钥（必填，32 位以上随机串）
//   ADMIN_USER   管理员用户名（默认 admin）
//   ADMIN_PASS   管理员密码（必填）
// 无状态多实例部署：账号不落库，普通账号密码由 SITE_SECRET 确定性推导
const SITE_SECRET = process.env.SITE_SECRET || crypto.randomBytes(32).toString('hex');
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const AUTH_OFF = process.env.AUTH_OFF === '1'; // 仅本地调试：关闭鉴权
// 未配置管理员密码时暂不启用鉴权（避免把站点锁死）；配置后自动生效
const AUTH_ENABLED = !AUTH_OFF && !!ADMIN_PASS;
const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;

function hmac(str) {
  return crypto.createHmac('sha256', SITE_SECRET).update(str).digest('base64url');
}
function issueToken(user) {
  const body = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + TOKEN_TTL_MS })).toString('base64url');
  return body + '.' + hmac(body);
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function verifyToken(token) {
  if (!token) return null;
  const i = token.lastIndexOf('.');
  if (i <= 0) return null;
  const body = token.slice(0, i);
  const sig = token.slice(i + 1);
  if (!safeEqual(sig, hmac(body))) return null;
  try {
    const obj = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!obj || !obj.u || !obj.exp || obj.exp < Date.now()) return null;
    return String(obj.u);
  } catch (_) { return null; }
}
// 普通账号的唯一合法密码：由 SECRET + 用户名推导，服务端无需存储
function userPassword(user) {
  return hmac('user:' + String(user).toLowerCase()).slice(0, 12);
}
function checkCredentials(u, p) {
  if (!u || !p) return false;
  if (u === ADMIN_USER) return !!ADMIN_PASS && safeEqual(p, ADMIN_PASS);
  return safeEqual(p, userPassword(u));
}
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((kv) => {
    const i = kv.indexOf('=');
    if (i > 0) out[kv.slice(0, i).trim()] = decodeURIComponent(kv.slice(i + 1).trim());
  });
  return out;
}
function authUser(req) {
  if (!AUTH_ENABLED) return ADMIN_USER; // 未配置密码：放行（网站暂公开）
  return verifyToken(parseCookies(req)['tv_auth']);
}
function readBody(req, limit = 16384) {
  return new Promise((resolve) => {
    let data = '';
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      data += c;
      if (data.length > limit) { done = true; resolve(''); }
    });
    req.on('end', () => { if (!done) resolve(data); });
    req.on('error', () => { if (!done) resolve(''); });
  });
}

// 全局兜底：未处理的 Promise rejection 只打日志，不让进程退出
process.on('unhandledRejection', (err) => {
  console.warn('[unhandledRejection]', err && err.message ? err.message : err);
});

const PORT = parseInt(process.env.PORT || '8000', 10);
const PUBLIC = path.join(__dirname, 'public');
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const CACHE_DIR = process.env.TMPDIR || process.env.TEMP || '/tmp';

// 采集源配置（按速度从快到慢排序，影响搜索结果默认顺序）
const SOURCES = [
  { id: 'jisu',    name: '极速', base: 'https://jszyapi.com/api.php/provide/vod/from/jsm3u8/' },
  { id: 'guangsu', name: '光速', base: 'https://api.guangsuapi.com/api.php/provide/vod/from/gsm3u8/' },
  { id: 'hongniu', name: '红牛', base: 'https://www.hongniuzy2.com/api.php/provide/vod/from/hnm3u8/' },
  { id: 'baidu',   name: '百度', base: 'https://api.apibdzy.com/api.php/provide/vod/from/dbm3u8/' },
  { id: 'wujin',   name: '无尽', base: 'https://api.wujinapi.com/api.php/provide/vod/from/wjm3u8/' },
];

// 五大类
const CATEGORY_META = {
  movie:   { label: '电影', icon: '🎬' },
  tv:      { label: '电视剧', icon: '📺' },
  variety: { label: '综艺', icon: '🎤' },
  anime:   { label: '动漫', icon: '🌸' },
  doc:     { label: '纪录片', icon: '🌍' },
  other:   { label: '其他', icon: '📦' },
};

// type_name 关键词 -> 五大类（同时用于 type_id 自动发现 + 前端 normalize）
function categorize(typeName) {
  const t = (typeName || '').trim();
  if (!t) return 'other';
  if (/纪录/.test(t)) return 'doc';
  if (/综艺|脱口秀/.test(t)) return 'variety';
  if (/动漫|动画|漫剧|剧场版|漫画/.test(t)) return 'anime';
  // 电影类：含"片"字或明显电影关键词
  if (/片$/.test(t) || /电影|动作|喜剧|爱情|科幻|恐怖|剧情|战争|悬疑|犯罪|冒险|灾难|武侠|古装|奇幻|惊悚|纪录/.test(t)) return 'movie';
  if (/剧/.test(t)) return 'tv';
  return 'other';
}

// ===== 成人内容过滤 =====
// 第一层：type_name 命中这些关键词 → 整个 type_id 不收录（子分类按钮/列表都不含）
const ADULT_TYPE_KEYWORDS = ['伦理', '三级', '写真', '两性', '擦边'];
// 第二层：片名/分类/简介命中这些关键词 → 该条目剔除（兜底，抓混在正常分类里的）
const ADULT_CONTENT_KEYWORDS = [
  '无码', '有码', '里番', '成人动漫', '成人动画', 'H漫', 'H动画',
  '色情', '情色', '黄片', '黄色片', '三级片',
  'AV女优', 'AV无码', 'AV有码',
  '自拍偷拍', '偷拍自拍', '国产自拍', '偷拍',
  '痴汉', '电车之狼', '乱伦', '近亲相奸',
  '巨乳', '爆乳', '波霸',
  '性爱', '做爱', '性交',
  '裸体', '裸露', '裸舞', '全裸',
  '无修正', '无码流出',
  '援交', '风俗娘',
  '女优', '男优',
  '潮吹', '中出', '颜射', '口交', '肛交',
  '义母', '继母', '继子', '继父', '小姨子', '姐夫', '嫂子',
  '人妻',
  'hentai', 'jav', 'porn',
];
const adultTypeFiltered = []; // 记录被过滤的成人分类，启动时打印
function isAdultTypeName(typeName) {
  const t = (typeName || '');
  return ADULT_TYPE_KEYWORDS.some((k) => t.includes(k));
}
function isAdultContent(item) {
  if (!item) return false;
  // 先查 type_name 层（搜索全站时，来自伦理片/三级等分类的条目靠这层拦截）
  if (isAdultTypeName(item.type_name)) return true;
  const text = [item.vod_name, item.type_name, item.vod_content, item.vod_remarks]
    .filter(Boolean).join(' ');
  return ADULT_CONTENT_KEYWORDS.some((k) => text.includes(k));
}

// sourceTypeIdMap[sourceId][typeIdStr] = category
const sourceTypeIdMap = {};
let typeMapReady = false;

// ===== type_id 自动发现：后台顺序扫不阻塞第一次请求 =====
let discoverPromise = null;
async function discoverTypeIds() {
  if (discoverPromise) return discoverPromise;
  discoverPromise = (async () => {
    if (typeMapReady) return;
    // 顺序扫，每个 t 间隔 80ms 避免被源站限流
    for (const s of SOURCES) {
      if (sourceTypeIdMap[s.id] && Object.keys(sourceTypeIdMap[s.id]).length >= 3) continue;
      sourceTypeIdMap[s.id] = {};
      for (let t = 1; t <= 60; t++) {
        try {
          const url = s.base + '?ac=list&pg=1&t=' + t;
          const json = await fetchJson(url, 5000);
          const first = (json.list || [])[0];
          if (first && first.type_name && json.list.length > 0) {
            if (isAdultTypeName(first.type_name)) {
              adultTypeFiltered.push(s.id + ':' + first.type_name);
            } else {
              const cat = categorize(first.type_name);
              const tid = String(t);
              sourceTypeIdMap[s.id][tid] = cat;
              // 顺便缓存 type_name + pagecount，避免 fetchList 再扫一遍
              tidNameCache[s.id + '#' + tid] = first.type_name;
              const pc = parseInt(json.pagecount, 10) || 0;
              tidPcCache[s.id + '#' + tid] = pc;
              // 同步更新 bestTidCache：每个 cat 的最大 pc
              const cacheKey = s.id + '#' + cat + '#all';
              const cur = bestTidCache[cacheKey];
              const curPc = cur ? (tidPcCache[s.id + '#' + cur] || 0) : 0;
              if (pc > curPc) bestTidCache[cacheKey] = tid;
            }
          }
        } catch (_) { /* 超时/403 等跳过 */ }
        await new Promise((r) => setTimeout(r, 80));
      }
    }
    typeMapReady = true;
    let summary = '';
    for (const s of SOURCES) {
      const counts = { movie: 0, tv: 0, variety: 0, anime: 0, doc: 0, other: 0 };
      for (const cat of Object.values(sourceTypeIdMap[s.id])) counts[cat]++;
      summary += `  ${s.id}: movie=${counts.movie} tv=${counts.tv} anime=${counts.anime} variety=${counts.variety} doc=${counts.doc} other=${counts.other}\n`;
    }
    console.log('[type_map] discovered:\n' + summary.trim());
    console.log('[adult_filter] excluded ' + adultTypeFiltered.length + ' adult types:', adultTypeFiltered.join(', '));
  })();
  return discoverPromise;
}

// 给某个源 + 某个 cat + 可选 sub 反查匹配的 type_id 列表
function getTypeIdsForCat(sourceId, cat, sub) {
  const map = sourceTypeIdMap[sourceId] || {};
  const all = Object.keys(map).filter((tid) => map[tid] === cat);
  if (!sub || sub === 'all') return all;
  // sub 模式：扫源站拿每个 type_id 对应的 type_name，包含 sub 关键词的才返回
  return all; // 粗略返回全部，sub 过滤在 fetchList 里做
}

// 扫某源某 type_id 的 type_name（轻量，只扫 typeMap 已知的那些）
async function getTypeNameOfTypeIds(source, tids) {
  const out = {};
  for (const tid of tids) {
    try {
      const url = source.base + '?ac=list&pg=1&t=' + tid;
      const json = await fetchJson(url, 5000);
      const first = (json.list || [])[0];
      if (first && first.type_name) out[tid] = first.type_name;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 50));
  }
  return out;
}

// 缓存 type_id → type_name 映射（避免每次扫）
const tidNameCache = {}; // sourceId#tid → type_name
const tidPcCache = {};  // sourceId#tid → pagecount
async function ensureTidNames(source, tids) {
  const missing = tids.filter((tid) => !tidNameCache[source.id + '#' + tid]);
  if (missing.length === 0) return;
  const names = await getTypeNameOfTypeIds(source, missing);
  for (const [tid, name] of Object.entries(names)) tidNameCache[source.id + '#' + tid] = name;
}

// ===== HTTP 抓取 =====
function fetchJson(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json,*/*' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return fetchJson(next, timeoutMs).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error('JSON parse failed')); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
  });
}

// 用流式方式代理文件（m3u8 / .ts / 图片），可选加 Referer 防盗链头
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

// ===== 数据解析 =====
function parseEpisodes(playUrl) {
  if (!playUrl) return [];
  const group = String(playUrl).split('$$$')[0] || '';
  return group.split('#').map((seg) => {
    const idx = seg.indexOf('$');
    if (idx < 0) return null;
    const name = seg.slice(0, idx).trim();
    const url = seg.slice(idx + 1).trim();
    if (!url) return null;
    return { name: name || '播放', url };
  }).filter(Boolean);
}

function normalizeVod(item, source) {
  return {
    source: source.id,
    sourceName: source.name,
    vod_id: item.vod_id,
    vod_name: item.vod_name,
    vod_pic: item.vod_pic || '',
    vod_remarks: item.vod_remarks || '',
    type_id: item.type_id,
    type_name: item.type_name || '',
    category: categorize(item.type_name),
    vod_year: item.vod_year || '',
    vod_area: item.vod_area || '',
  };
}

// ===== API 层 =====
// 拉单页原始 JSON（fetchList 内部用）
async function fetchRawList(source, { pg, t, wd }) {
  const params = new URLSearchParams();
  params.set('ac', 'list');
  if (pg) params.set('pg', pg);
  if (t) params.set('t', t);
  if (wd) params.set('wd', wd);
  const url = source.base + '?' + params.toString();
  const json = await fetchJson(url);
  return { json, url };
}

// 缓存：source#cat#sub → best tid（pagecount 最大的那个）
const bestTidCache = {};

// ===== 列表结果短时缓存（60 秒）：重复访问 / 翻回上一页秒开 =====
const listCache = new Map();
const LIST_CACHE_TTL = 60 * 1000;
const LIST_CACHE_MAX = 200;
function listCacheGet(key) {
  const v = listCache.get(key);
  if (!v) return null;
  if (Date.now() - v.ts > LIST_CACHE_TTL) { listCache.delete(key); return null; }
  return v.data;
}
function listCachePut(key, data) {
  listCache.set(key, { ts: Date.now(), data });
  while (listCache.size > LIST_CACHE_MAX) {
    listCache.delete(listCache.keys().next().value);
  }
}

// 单源 list，可按 cat + sub 过滤
// cat 模式：先扫所有匹配 type_id 的 pagecount，选**最大的那个**（数据最丰富）来翻页
//           pagecount 就是那个 type_id 的真实页数（20 条/页）
async function fetchList(source, { pg, wd, cat, sub }) {
  if (cat && cat !== 'all') {
    let tids = getTypeIdsForCat(source.id, cat, sub);
    // 兜底：discoverPromise 还没跑完 → 等一下
    if (tids.length === 0 && !typeMapReady) {
      await discoverTypeIds();
      tids = getTypeIdsForCat(source.id, cat, sub);
    }
    if (tids.length > 0) {
      // 若指定了 sub，过滤到 type_name 包含 sub 关键词的 type_id
      if (sub && sub !== 'all') {
        await ensureTidNames(source, tids);
        tids = tids.filter((tid) => {
          const name = tidNameCache[source.id + '#' + tid] || '';
          return name.includes(sub) || sub.includes(name);
        });
      }

      // 选 pagecount 最大的 type_id 来翻页
      const cacheKey = source.id + '#' + cat + '#' + (sub || 'all');
      let bestTid = bestTidCache[cacheKey];
      if (!bestTid || !tids.includes(bestTid)) {
        // 扫描每个 type_id 的 pagecount
        let bestPc = 0;
        bestTid = tids[0];
        for (const tid of tids) {
          try {
            const { json } = await fetchRawList(source, { pg: 1, t: tid });
            const pc = parseInt(json.pagecount, 10) || 0;
            if (pc > bestPc) { bestPc = pc; bestTid = tid; }
            // 同时缓存 type_name
            if (json.list && json.list[0] && json.list[0].type_name) {
              tidNameCache[source.id + '#' + tid] = json.list[0].type_name;
            }
          } catch (_) {}
          await new Promise((r) => setTimeout(r, 50));
        }
        bestTidCache[cacheKey] = bestTid;
      }

      // 用 bestTid 翻页
      const { json } = await fetchRawList(source, { pg, t: bestTid, wd });
      const list = (json.list || []).map((it) => normalizeVod(it, source)).filter((it) => !isAdultContent(it));
      return {
        source: source.id, sourceName: source.name,
        page: json.page || pg, pagecount: json.pagecount || 0, total: json.total || list.length,
        list,
        typeNameOfCurrentTid: tidNameCache[source.id + '#' + bestTid] || '',
      };
    }
  }
  // 无 cat 或没匹配到 type_id：直接拉 wd=搜索（不带 t）
  const { json } = await fetchRawList(source, { pg, wd });
  const list = (json.list || []).map((it) => normalizeVod(it, source)).filter((it) => !isAdultContent(it));
  return {
    source: source.id, sourceName: source.name,
    page: json.page, pagecount: json.pagecount, total: json.total,
    list,
  };
}

// 批量补封面：把一批 vod_id 用逗号拼接，一次 detail 请求拿回来
async function batchFillPics(source, items) {
  if (!items || items.length === 0) return;
  // 分批（MacCMS 通常支持几十条 ids，保守每次 30 条）
  const BATCH = 30;
  for (let i = 0; i < items.length; i += BATCH) {
    const chunk = items.slice(i, i + BATCH);
    const ids = chunk.map((x) => x.vod_id).join(',');
    const url = source.base + '?ac=detail&ids=' + ids;
    try {
      const json = await fetchJson(url);
      const picMap = {};
      for (const d of (json.list || [])) {
        picMap[d.vod_id] = d.vod_pic || '';
      }
      for (const it of chunk) {
        if (!it.vod_pic) it.vod_pic = picMap[it.vod_id] || '';
      }
    } catch (_) { /* detail 失败就空着 */ }
  }
}

// 单源 detail
async function fetchDetail(source, ids) {
  const url = source.base + '?ac=detail&ids=' + encodeURIComponent(ids);
  const json = await fetchJson(url);
  const item = (json.list || [])[0];
  if (!item) return null;
  // 成人内容直接不返回详情（防止通过详情页/播放页直接访问）
  if (isAdultContent(item)) return null;
  const eps = parseEpisodes(item.vod_play_url);
  return {
    ...normalizeVod(item, source),
    vod_content: item.vod_content || '',
    vod_actor: item.vod_actor || '',
    vod_director: item.vod_director || '',
    vod_play_from: item.vod_play_from || '',
    episodes: eps,
  };
}

// ===== MIME / 静态 =====
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png':  'image/png',
  '.apk':  'application/vnd.android.package-archive',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.woff2':'font/woff2',
  '.map':  'application/json',
  '.txt':  'text/plain; charset=utf-8',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts':   'video/mp2t',
  '.mp4':  'video/mp4',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(PUBLIC, urlPath);
  if (!filePath.startsWith(PUBLIC)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not Found'); }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache',
    });
    res.end(data);
  });
}

// ===== 分片代理内存缓存（LRU）=====
const SEG_CACHE_MAX = 300; // 最多缓存 300 个分片
const SEG_CACHE_SIZE_LIMIT = 60 * 1024 * 1024; // 60MB 总上限
const segCache = new Map(); // url -> { buf, ts }
let segCacheTotal = 0;

function cacheGet(url) {
  const v = segCache.get(url);
  if (!v) return null;
  // 访问时放到末尾（LRU）
  segCache.delete(url);
  segCache.set(url, v);
  return v;
}
function cachePut(url, buf) {
  const old = segCache.get(url);
  if (old) segCacheTotal -= old.buf.length;
  segCache.set(url, { buf, ts: Date.now() });
  segCacheTotal += buf.length;
  // 驱逐最老的
  while (segCache.size > SEG_CACHE_MAX || segCacheTotal > SEG_CACHE_SIZE_LIMIT) {
    const [k, v] = segCache.entries().next().value;
    segCache.delete(k);
    segCacheTotal -= v.buf.length;
  }
}

// ===== HTTP Server =====
const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, 'http://localhost');
  const p = parsed.pathname;
  const qs = parsed.searchParams;

  // ---- 登录 / 登出（无需登录态）----
  if (p === '/api/login' && req.method === 'POST') {
    const raw = await readBody(req);
    let u = '';
    let pw = '';
    try { const o = JSON.parse(raw || '{}'); u = String(o.u || '').trim(); pw = String(o.p || ''); } catch (_) {}
    if (!checkCredentials(u, pw)) return sendJson(res, 401, { code: 0, msg: '用户名或密码错误' });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': 'tv_auth=' + issueToken(u) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800',
      'Cache-Control': 'no-store',
    });
    return res.end(JSON.stringify({ code: 1, user: u, isAdmin: u === ADMIN_USER }));
  }
  if (p === '/api/logout') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': 'tv_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
    });
    return res.end(JSON.stringify({ code: 1 }));
  }

  // 登录页放行（页面样式/脚本全部内联，不依赖其它静态资源）
  if (p === '/login' || p === '/login.html') {
    if (authUser(req)) { res.writeHead(302, { Location: '/' }); return res.end(); }
    return serveStatic(req, res);
  }
  // PWA 资源放行：安装与数字资产链接校验需要未登录即可读取
  if (p === '/manifest.json' || p === '/sw.js' || p === '/icon-192.png' || p === '/icon-512.png' || p === '/app.apk' || p.startsWith('/.well-known/')) {
    return serveStatic(req, res);
  }

  // ---- 其余全部需要登录 ----
  const currentUser = authUser(req);
  if (!currentUser) {
    // 分片代理和健康检查不需要登录（视频源是公开的）
    if (p === '/api/seg' || p === '/api/health') { /* 放行 */ }
    else if (p.startsWith('/api/')) return sendJson(res, 401, { code: 0, msg: '请先登录' });
    else { res.writeHead(302, { Location: '/login.html' }); return res.end(); }
  }

  if (p === '/api/me') {
    return sendJson(res, 200, { code: 1, user: currentUser, isAdmin: currentUser === ADMIN_USER });
  }
  // 仅管理员可"注册"新账号：密码由服务端推导，无需存储
  if (p === '/api/admin/create-user' && req.method === 'POST') {
    if (currentUser !== ADMIN_USER) return sendJson(res, 403, { code: 0, msg: '无权限' });
    const raw = await readBody(req);
    let nu = '';
    try { nu = String(JSON.parse(raw || '{}').u || '').trim(); } catch (_) {}
    if (!/^[A-Za-z0-9_-]{3,20}$/.test(nu)) return sendJson(res, 400, { code: 0, msg: '用户名需 3-20 位字母/数字/下划线' });
    if (nu.toLowerCase() === ADMIN_USER.toLowerCase()) return sendJson(res, 400, { code: 0, msg: '该用户名不可用' });
    return sendJson(res, 200, { code: 1, user: nu, password: userPassword(nu) });
  }

  if (p === '/api/sources') {
    return sendJson(res, 200, {
      code: 1,
      sources: SOURCES.map((s) => ({ id: s.id, name: s.name })),
      categories: CATEGORY_META,
      typeMapReady,
    });
  }

  if (p === '/api/list') {
    discoverTypeIds().catch(() => {}); // 不阻塞，后台继续扫
    const source = qs.get('source') || 'all';
    const pg = qs.get('pg') || '1';
    const wd = qs.get('wd') || '';
    const cat = qs.get('cat') || '';
    const sub = qs.get('sub') || '';
    const targets = source === 'all' ? SOURCES : SOURCES.filter((s) => s.id === source);
    if (targets.length === 0) return sendJson(res, 400, { code: 0, msg: 'unknown source' });

    const listKey = [source, pg, wd, cat, sub].join('|');
    const cachedList = listCacheGet(listKey);
    if (cachedList) return sendJson(res, 200, cachedList);

    try {
      const results = await Promise.allSettled(targets.map((s) => fetchList(s, { pg, wd, cat, sub })));
      const ok = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
      const failed = results.map((r, i) => r.status === 'rejected' ? targets[i].id : null).filter(Boolean);

      // 批量补封面（每个源自己补自己页内的 item）
      await Promise.allSettled(ok.map((r, i) => {
        const origIdx = results.findIndex((rr, idx) => rr.status === 'fulfilled' && targets[idx].id === r.source);
        return batchFillPics(targets[origIdx], r.list);
      }));

      // 合并去重
      let merged = [];
      const seen = new Set();
      for (const r of ok) {
        for (const it of r.list) {
          const key = (it.vod_name || '').trim() + '|' + (it.vod_year || '') + '|' + (it.type_name || '');
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(it);
        }
      }
      // pagecount：取所有源中**最小的那个**（最保守不越界）
      const pcs = ok.map((r) => parseInt(r.pagecount, 10) || 0).filter((p) => p > 0);
      const pc = pcs.length > 0 ? Math.min(...pcs) : 0;
      const payload = {
        code: 1, results: ok, failed, list: merged, count: merged.length,
        pagecount: pc,
        page: ok[0]?.page || parseInt(pg, 10),
      };
      listCachePut(listKey, payload);
      return sendJson(res, 200, payload);
    } catch (e) {
      return sendJson(res, 500, { code: 0, msg: 'list error: ' + e.message });
    }
  }

  // === 子分类列表：/api/cats?cat=movie ===
  // 返回指定大类下有哪些子类（type_name 去重），以及每个子类出现的次数
  if (p === '/api/cats') {
    discoverTypeIds().catch(() => {});
    const cat = qs.get('cat') || '';
    if (!cat) return sendJson(res, 400, { code: 0, msg: 'missing cat' });

    try {
      // 对所有源并发扫，拿每个 type_id 对应的 type_name（如果还没缓存就扫一次）
      const allTids = [];
      for (const s of SOURCES) {
        allTids.push({ source: s, tids: getTypeIdsForCat(s.id, cat) });
      }
      // 先 ensure type_name
      await Promise.allSettled(allTids.map(({ source, tids }) => ensureTidNames(source, tids)));

      // 聚合：type_name → 出现次数（跨源）
      const subCount = {};
      const subIds = {}; // type_name → 各源 type_id 组合（用于 sub 过滤）
      for (const { source, tids } of allTids) {
        for (const tid of tids) {
          const name = tidNameCache[source.id + '#' + tid];
          if (!name) continue;
          // 归一化：去掉常见后缀
          const key = name.replace(/片$|剧$|类$/, '');
          subCount[key] = (subCount[key] || 0) + 1;
          if (!subIds[key]) subIds[key] = [];
          subIds[key].push(source.id + ':' + tid);
        }
      }
      // 按出现次数排序
      const subs = Object.entries(subCount)
        .map(([name, cnt]) => ({ name, count: cnt }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 30);

      return sendJson(res, 200, { code: 1, cat, subs });
    } catch (e) {
      return sendJson(res, 500, { code: 0, msg: 'cats error: ' + e.message });
    }
  }

  if (p === '/api/detail') {
    const source = qs.get('source');
    const ids = qs.get('ids');
    const s = SOURCES.find((x) => x.id === source);
    if (!s || !ids) return sendJson(res, 400, { code: 0, msg: 'missing source or ids' });
    try {
      const detail = await fetchDetail(s, ids);
      if (!detail) return sendJson(res, 404, { code: 0, msg: 'not found' });
      return sendJson(res, 200, { code: 1, data: detail });
    } catch (e) {
      return sendJson(res, 502, { code: 0, msg: 'source error: ' + e.message });
    }
  }

  // === 封面代理：/api/proxy-img?url=<encoded> ===
  if (p === '/api/proxy-img') {
    const url = qs.get('url');
    if (!url) { res.writeHead(400); return res.end('missing url'); }
    if (!/^https?:\/\//.test(url)) { res.writeHead(400); return res.end('bad url'); }
    // 先用缓存
    const cached = cacheGet(url);
    if (cached) {
      const ext = path.extname(new URL(url).pathname).toLowerCase();
      const mime = MIME[ext] || 'image/jpeg';
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': cached.buf.length,
        'Cache-Control': 'public, max-age=3600',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(cached.buf);
    }
    try {
      const upstream = await proxyBinary(url);
      const chunks = [];
      upstream.on('data', (c) => chunks.push(c));
      upstream.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (upstream.statusCode === 200 && upstream.headers['content-type']) cachePut(url, buf);
        res.writeHead(upstream.statusCode, {
          'Content-Type': upstream.headers['content-type'] || 'image/jpeg',
          'Content-Length': buf.length,
          'Cache-Control': 'public, max-age=3600',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(buf);
      });
      upstream.on('error', () => { res.writeHead(502); res.end('upstream error'); });
    } catch (e) {
      res.writeHead(502);
      res.end('proxy error: ' + e.message);
    }
    return;
  }

  // === m3u8 / .ts 分片代理：/api/seg?url=<encoded> ===
  // 前端 DPlayer 加载 /api/seg?url=https://xxx.m3u8 时，
  // 代理服务器拉取 m3u8 文本，把里面所有相对分片路径改成 /api/seg?url=<绝对URL> 再返回
  // .ts 分片直接代理 + 缓存
  if (p === '/api/seg') {
    const url = qs.get('url');
    if (!url) { res.writeHead(400); return res.end('missing url'); }
    if (!/^https?:\/\//.test(url)) { res.writeHead(400); return res.end('bad url'); }

    const ext = path.extname(new URL(url).pathname).toLowerCase();

    // ==== m3u8 清单：重写所有分片路径为代理路径 ====
    if (ext === '.m3u8') {
      try {
        const upstream = await proxyBinary(url);
        let body = '';
        upstream.setEncoding('utf8');
        upstream.on('data', (c) => { body += c; });
        upstream.on('end', () => {
          // 检测并解码 ASCII 混淆 m3u8（每行一个数字，如 35=# 69=E 88=X 84=T）
          const bodyLines = body.split('\n');
          const allDigits = bodyLines.filter(l => l.trim()).every(l => /^\d+$/.test(l.trim()));
          if (allDigits && bodyLines.length > 3) {
            body = bodyLines.map(l => {
              const n = parseInt(l.trim(), 10);
              return (n >= 0 && n <= 127) ? String.fromCharCode(n) : l;
            }).join('');
          }
          // 基地址
          const base = url.slice(0, url.lastIndexOf('/') + 1);
          const rewritten = body.split('\n').map((line) => {
            const t = line.trim();
            if (!t) return line;
            // #EXT-X-KEY 的 URI 也必须重写，否则 enc.key 会按代理 base 解析成 /api/enc.key → 404
            if (/^#EXT-X-KEY/i.test(t)) {
              return line.replace(/URI="([^"]+)"/, (m, u) => {
                const abs = /^https?:\/\//i.test(u) ? u : new URL(u, base).toString();
                return 'URI="/api/seg?url=' + encodeURIComponent(abs) + '"';
              });
            }
            if (t.startsWith('#')) return line; // 其他注释/标签不处理
            // 已经是绝对 URL
            if (/^https?:\/\//i.test(t)) {
              return '/api/seg?url=' + encodeURIComponent(t);
            }
            // 相对路径：拼上 base
            const abs = new URL(t, base).toString();
            return '/api/seg?url=' + encodeURIComponent(abs);
          }).join('\n');
          res.writeHead(upstream.statusCode, {
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-cache',
            'Content-Length': Buffer.byteLength(rewritten),
          });
          res.end(rewritten);
        });
        upstream.on('error', () => { res.writeHead(502); res.end('upstream m3u8 error'); });
      } catch (e) { res.writeHead(502); res.end('proxy m3u8 error: ' + e.message); }
      return;
    }

    // ==== 分片文件（.ts / .mp4 / 其他）：带 Range 时透传并流式返回，支持前端多路并发 ====
    const range = req.headers.range;
    try {
      if (range) {
        const upstream = await proxyBinary(url, { range });
        if (res.writableEnded || res.destroyed) { try { upstream.destroy(); } catch (e) {} return; }
        const headers = {
          'Content-Type': MIME[ext] || upstream.headers['content-type'] || 'application/octet-stream',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=3600',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
        };
        if (upstream.headers['content-length']) headers['Content-Length'] = upstream.headers['content-length'];
        if (upstream.headers['content-range']) headers['Content-Range'] = upstream.headers['content-range'];
        res.writeHead(upstream.statusCode, headers);
        upstream.pipe(res);
        // 客户端断开（切集、跳转、返回页面）时必须掐断上游，否则连接会一直挂着
        const kill = () => { try { upstream.destroy(); } catch (e) {} };
        res.on('close', kill);
        res.on('finish', kill);
        return;
      }

      // 无 Range：整片下载 + 内存缓存
      const cached = cacheGet(url);
      if (cached) {
        const mime = MIME[ext] || 'application/octet-stream';
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': cached.buf.length,
          'Cache-Control': 'public, max-age=7200',
          'Access-Control-Allow-Origin': '*',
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
        const mime = MIME[ext] || upstream.headers['content-type'] || 'application/octet-stream';
        res.writeHead(upstream.statusCode, {
          'Content-Type': mime,
          'Content-Length': buf.length,
          'Cache-Control': 'public, max-age=7200',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(buf);
      });
      upstream.on('error', () => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(502); res.end('upstream seg error');
      });
    } catch (e) {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(502); res.end('proxy seg error: ' + e.message);
    }
    return;
  }

  if (p === '/api/health') {
    if (!typeMapReady) await discoverTypeIds();
    const results = await Promise.allSettled(SOURCES.map((s) => fetchList(s, { pg: '1' })));
    const health = SOURCES.map((s, i) => ({ id: s.id, name: s.name, ok: results[i].status === 'fulfilled' }));
    return sendJson(res, 200, { code: 1, health, segCacheSize: segCache.size, segCacheBytes: segCacheTotal });
  }

  // 默认静态文件
  serveStatic(req, res);
});

// ===== 启动：优先读 type_map.json（构建时预生成），避免每次冷启动在线扫描 30~60 秒 =====
function loadTypeMapFromFile() {
  try {
    const file = path.join(__dirname, 'type_map.json');
    if (!fs.existsSync(file)) return false;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const srcs = raw.sources || {};
    let loaded = 0;
    for (const s of SOURCES) {
      const m = srcs[s.id];
      if (!m) continue;
      sourceTypeIdMap[s.id] = {};
      for (const [tid, info] of Object.entries(m)) {
        const name = (info && typeof info === 'object') ? info.name : info;
        if (!name) continue;
        if (isAdultTypeName(name)) { adultTypeFiltered.push(s.id + ':' + name); continue; }
        const cat = (info && info.cat) || categorize(name);
        sourceTypeIdMap[s.id][tid] = cat;
        tidNameCache[s.id + '#' + tid] = name;
        const pc = (info && typeof info === 'object') ? (parseInt(info.pc, 10) || 0) : 0;
        tidPcCache[s.id + '#' + tid] = pc;
        // 初始化 bestTid：每个 cat 取 pagecount 最大的 type_id
        const key = s.id + '#' + cat + '#all';
        const cur = bestTidCache[key];
        const curPc = cur ? (tidPcCache[s.id + '#' + cur] || 0) : 0;
        if (pc > curPc) bestTidCache[key] = tid;
        loaded++;
      }
    }
    if (loaded === 0) return false;
    typeMapReady = true;
    console.log('[type_map] loaded ' + loaded + ' types from type_map.json (generatedAt=' +
      (raw.generatedAt || '?') + '), adult filtered=' + adultTypeFiltered.length);
    return true;
  } catch (e) {
    console.warn('[type_map] read type_map.json failed: ' + e.message);
    return false;
  }
}

// 启动
loadTypeMapFromFile();
server.listen(PORT, '0.0.0.0', () => {
  console.log(`TV site running: http://localhost:${PORT}`);
  if (!AUTH_OFF) {
    if (!AUTH_ENABLED) console.warn('[auth] 未配置 ADMIN_PASS：登录保护未启用（网站当前公开可访问）');
    else if (!process.env.SITE_SECRET) console.warn('[auth] 未配置 SITE_SECRET：登录态会在实例重启后失效');
    else console.log('[auth] 登录保护已启用，管理员账号：' + ADMIN_USER);
  }
  // 没有预生成文件时，才走后台上线扫描（首次请求会慢）
  if (!typeMapReady) {
    console.log('[type_map] type_map.json missing, discovering online (first request will be slow)');
    discoverTypeIds().catch((e) => console.warn('[type_map] discover failed:', e.message));
  }
});
