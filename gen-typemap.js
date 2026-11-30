/* 预扫描各源 type_id → type_name/pagecount，生成 type_map.json
 * 目的：运行时直接读文件，避免每次冷启动等待 30~60 秒的在线扫描
 * 用法：node gen-typemap.js
 * 注意：SOURCES / categorize / ADULT_TYPE_KEYWORDS 需与 server.js 保持一致
 */
const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');

const SOURCES = [
  { id: 'hongniu', name: '红牛', base: 'https://www.hongniuzy2.com/api.php/provide/vod/from/hnm3u8/' },
  { id: 'baidu',   name: '百度', base: 'https://api.apibdzy.com/api.php/provide/vod/from/dbm3u8/' },
  { id: 'wujin',   name: '无尽', base: 'https://api.wujinapi.com/api.php/provide/vod/from/wjm3u8/' },
  { id: 'jisu',    name: '极速', base: 'https://jszyapi.com/api.php/provide/vod/from/jsm3u8/' },
  { id: 'guangsu', name: '光速', base: 'https://api.guangsuapi.com/api.php/provide/vod/from/gsm3u8/' },
];
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const ADULT_TYPE_KEYWORDS = ['伦理', '三级', '写真', '两性', '擦边'];

function isAdultTypeName(typeName) {
  return ADULT_TYPE_KEYWORDS.some((k) => (typeName || '').includes(k));
}
function categorize(typeName) {
  const t = (typeName || '').trim();
  if (!t) return 'other';
  if (/纪录/.test(t)) return 'doc';
  if (/综艺|脱口秀/.test(t)) return 'variety';
  if (/动漫|动画|漫剧|剧场版|漫画/.test(t)) return 'anime';
  if (/片$/.test(t) || /电影|动作|喜剧|爱情|科幻|恐怖|剧情|战争|悬疑|犯罪|冒险|灾难|武侠|古装|奇幻|惊悚|纪录/.test(t)) return 'movie';
  if (/剧/.test(t)) return 'tv';
  return 'other';
}

function fetchJson(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json,*/*' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return fetchJson(new URL(res.headers.location, url).toString(), timeoutMs).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
  });
}

async function scanSource(s) {
  const map = {};
  let filtered = 0;
  for (let t = 1; t <= 60; t++) {
    try {
      const json = await fetchJson(s.base + '?ac=list&pg=1&t=' + t);
      const first = (json.list || [])[0];
      if (first && first.type_name && json.list.length > 0) {
        if (isAdultTypeName(first.type_name)) {
          filtered++;
        } else {
          map[t] = {
            name: first.type_name,
            cat: categorize(first.type_name),
            pc: parseInt(json.pagecount, 10) || 0,
          };
        }
      }
    } catch (_) { /* 超时/403 跳过 */ }
    await new Promise((r) => setTimeout(r, 80)); // 单源内串行 + 间隔，避免限流
  }
  return { map, filtered };
}

(async () => {
  const started = Date.now();
  // 5 个源并行（不同域名），单源内部串行
  const results = await Promise.all(SOURCES.map(async (s) => ({ id: s.id, ...(await scanSource(s)) })));
  const out = { generatedAt: new Date().toISOString(), sources: {} };
  for (const r of results) {
    out.sources[r.id] = r.map;
    const cats = {};
    for (const v of Object.values(r.map)) cats[v.cat] = (cats[v.cat] || 0) + 1;
    console.log(`[gen-typemap] ${r.id}: types=${Object.keys(r.map).length} adult_filtered=${r.filtered} ` + JSON.stringify(cats));
  }
  fs.writeFileSync(path.join(__dirname, 'type_map.json'), JSON.stringify(out));
  console.log(`[gen-typemap] written type_map.json in ${((Date.now() - started) / 1000).toFixed(1)}s`);
})().catch((e) => {
  console.error('[gen-typemap] failed:', e.message);
  process.exit(1);
});
