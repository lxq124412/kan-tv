/* 看电视 - 前端逻辑（Vue3 SPA，hash 路由） */
const { createApp, ref, reactive, computed, onMounted, onUnmounted, nextTick, watch } = Vue;

/* ===== 分片并发下载：单分片内部用 HTTP Range 多路并行，配合预取 ===== */
const SEG_CACHE = new Map();      // url -> ArrayBuffer（已下载完成的分片）
const SEG_PENDING = new Map();    // url -> Promise<ArrayBuffer>（正在下载）
const SEG_LIST = [];              // 当前播放列表的全部分片绝对地址
const SEG_INDEX = new Map();      // url -> 序号
const SEG_START = [];             // 每个分片的开始时间（秒，累加）
const SEG_CACHE_MAX = 32;         // 最多缓存 32 片
const SEG_PREFETCH_COUNT = 6;     // 命中一片后额外并发预取 6 片
const SEG_RANGE_CHUNK = 1024 * 1024; // 单个 Range 请求 1MB
const SEG_RANGE_PARTS = 4;        // 每轮并发 4 个 Range 请求
const SEG_RANGE_MAX = 16;         // 单片最多 16MB（防止异常超大文件）
const SEG_STAT = { hits: 0, ranges: 0, fulls: 0, errors: 0, last: '' };

function segClear() {
  SEG_CACHE.clear();
  SEG_PENDING.clear();
  SEG_LIST.length = 0;
  SEG_INDEX.clear();
  SEG_START.length = 0;
}
function segAbs(base, ref) {
  try { return new URL(ref, base).href; } catch (e) { return ref; }
}
function segPut(url, buf) {
  if (SEG_CACHE.size >= SEG_CACHE_MAX) {
    const first = SEG_CACHE.keys().next().value;
    if (first !== undefined) SEG_CACHE.delete(first);
  }
  SEG_CACHE.set(url, buf);
}
function segFetch(url) {
  if (SEG_CACHE.has(url)) return Promise.resolve(SEG_CACHE.get(url));
  if (SEG_PENDING.has(url)) return SEG_PENDING.get(url);
  const p = fetch(url, { cache: 'default' })
    .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
    .then((buf) => { segPut(url, buf); return buf; })
    .finally(() => { SEG_PENDING.delete(url); });
  SEG_PENDING.set(url, p);
  return p;
}
function segParse(base, text) {
  const list = [];
  const durs = [];
  let pending = 0;
  text.split('\n').forEach((line) => {
    const s = line.trim();
    if (!s) return;
    if (s.startsWith('#EXTINF:')) {
      const v = parseFloat(s.slice(8));
      pending = Number.isFinite(v) ? v : 0;
      return;
    }
    if (s.startsWith('#')) return;
    list.push(segAbs(base, s));
    durs.push(pending || 0);
    pending = 0;
  });
  SEG_LIST.length = 0;
  SEG_INDEX.clear();
  SEG_START.length = 0;
  let acc = 0;
  list.forEach((u, i) => {
    SEG_LIST.push(u);
    SEG_START.push(acc);
    if (!SEG_INDEX.has(u)) SEG_INDEX.set(u, i);
    acc += durs[i] || 0;
  });
}
async function segLoadList(m3u8Url) {
  segClear();
  try {
    const r = await fetch(m3u8Url, { cache: 'no-store' });
    if (!r.ok) return;
    let text = await r.text();
    if (/#EXT-X-STREAM-INF/i.test(text)) {
      const lines = text.split('\n').map((s) => s.trim());
      const si = lines.findIndex((l) => /^#EXT-X-STREAM-INF/i.test(l));
      let sub = '';
      for (let i = si + 1; i < lines.length; i++) {
        if (lines[i] && !lines[i].startsWith('#')) { sub = lines[i]; break; }
      }
      if (!sub) return;
      const subUrl = segAbs(m3u8Url, sub);
      const r2 = await fetch(subUrl, { cache: 'no-store' });
      if (!r2.ok) return;
      text = await r2.text();
      segParse(subUrl, text);
      return;
    }
    segParse(m3u8Url, text);
  } catch (e) {}
}
function segPrefetchAround(url) {
  const i = SEG_INDEX.get(url);
  if (i === undefined) return;
  segPrefetchFrom(i + 1, SEG_PREFETCH_COUNT);
}
// 从第 idx 片开始并发预取 count 片（跳转后调用，把目标位置往前拉）
function segPrefetchFrom(idx, count) {
  if (!SEG_LIST.length) return;
  const start = Math.max(0, idx);
  const end = Math.min(SEG_LIST.length, start + count);
  for (let i = start; i < end; i++) {
    const u = SEG_LIST[i];
    if (!u || SEG_CACHE.has(u) || SEG_PENDING.has(u)) continue;
    segFetch(u).catch(() => {});
  }
}
// 根据播放时间找到对应的分片序号
function segIndexAt(t) {
  if (!SEG_START.length) return -1;
  let lo = 0;
  let hi = SEG_START.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (SEG_START[mid] <= t) {
      if (mid === SEG_START.length - 1 || SEG_START[mid + 1] > t) return mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return 0;
}
function newSegStats() {
  return {
    aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0, bwEstimate: 0,
    loading: { start: 0, first: 0, end: 0 },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, end: 0 },
  };
}
// 自定义分片加载器：hls.js 一次只要一片，这里在片内用 Range 多路并发下载
class SegRangeLoader {
  constructor(config) {
    this.config = config || {};
    this.stats = newSegStats();
    this.native = null;
    this.ctrl = null;
    this.aborted = false;
  }
  destroy() { this.aborted = true; this._kill(); }
  abort() { this._kill(); }
  _kill() {
    if (this.native) { try { this.native.destroy(); } catch (e) {} this.native = null; }
    if (this.ctrl) { try { this.ctrl.abort(); } catch (e) {} this.ctrl = null; }
  }
  load(context, config, callbacks) {
    if (this.aborted) return;
    const url = context.url;
    // EXT-X-BYTERANGE 这类分片交给原生加载器，避免边界处理出错
    if (context.rangeStart != null) { this._delegate(context, config, callbacks); return; }
    const hit = SEG_CACHE.get(url);
    if (hit) {
      SEG_STAT.hits++;
      this._emit(hit, 1, url, context, callbacks);
      return;
    }
    const pend = SEG_PENDING.get(url);
    if (pend) {
      // 预取已在下载同一片，直接等它的结果，避免重复请求
      const self = this;
      pend.then((buf) => { if (!self.aborted) self._emit(buf, 1, url, context, callbacks); })
        .catch(() => { if (!self.aborted) self._rangeLoad(url, config, callbacks, context); });
      return;
    }
    this._rangeLoad(url, config, callbacks, context);
  }
  // 命中缓存 / 预取完成后，异步回调（同步回调会打乱 hls.js 内部状态）
  _emit(buf, chunks, url, context, callbacks) {
    const stats = this.stats = newSegStats();
    const now = performance.now();
    const data = buf.slice(0); // 复制一份，防止被 transmuxer 转移后缓存失效
    stats.loaded = data.byteLength;
    stats.total = data.byteLength;
    stats.chunkCount = chunks;
    stats.loading = { start: now, first: now, end: now };
    stats.parsing = { start: now, end: now };
    setTimeout(() => {
      if (this.aborted) return;
      segPrefetchAround(url);
      try { callbacks.onSuccess({ url, data }, stats, context, null); } catch (e) {}
    }, 0);
  }
  _delegate(context, config, callbacks) {
    const NativeLoader = window.Hls && Hls.DefaultConfig && Hls.DefaultConfig.loader;
    if (!NativeLoader) { this._fullLoad(context, config, callbacks); return; }
    const loader = this.native = new NativeLoader(config);
    loader.load(context, config, {
      onSuccess: (res, stats, ctx, net) => {
        try { if (res && res.data && res.data.byteLength) segPut(context.url, res.data.slice(0)); } catch (e) {}
        if (callbacks.onSuccess) callbacks.onSuccess(res, stats, ctx, net);
      },
      onError: (e, c, n, s) => { if (callbacks.onError) callbacks.onError(e, c, n, s); },
      onProgress: (s, c, d, n) => { if (callbacks.onProgress) callbacks.onProgress(s, c, d, n); },
      onTimeout: (s, c) => { if (callbacks.onTimeout) callbacks.onTimeout(s, c); },
    });
  }
  // 服务端不支持 Range 时的兜底：整片直接下载
  _fullLoad(context, config, callbacks) {
    const url = context.url;
    const stats = this.stats = newSegStats();
    const t0 = performance.now();
    stats.loading.start = t0;
    const ctrl = this.ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, (config && config.fragLoadingTimeOut) || 40000);
    fetch(url, { signal: ctrl.signal, cache: 'default' })
      .then((r) => { if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
      .then((buf) => {
        clearTimeout(timer);
        if (this.aborted) return;
        SEG_STAT.fulls++;
        const now = performance.now();
        stats.loaded = stats.total = buf.byteLength;
        stats.chunkCount = 1;
        stats.loading.first = stats.loading.end = now;
        segPut(url, buf.slice(0));
        segPrefetchAround(url);
        try { callbacks.onSuccess({ url, data: buf }, stats, context, null); } catch (e) {}
      })
      .catch((err) => {
        clearTimeout(timer);
        if (this.aborted || (err && err.name === 'AbortError')) {
          if (callbacks.onTimeout && !this.aborted) callbacks.onTimeout(stats, context);
          return;
        }
        SEG_STAT.errors++;
        SEG_STAT.last = (err && err.message) || String(err);
        if (callbacks.onError) callbacks.onError({ code: 0, text: (err && err.message) || 'network', type: 'networkError' }, context, null, stats);
      });
  }
  _rangeLoad(url, config, callbacks, context) {
    const stats = this.stats = newSegStats();
    const t0 = performance.now();
    stats.loading.start = t0;
    const ctrl = this.ctrl = new AbortController();
    const signal = ctrl.signal;
    let done = false;
    let triedFull = false;
    const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, (config && config.fragLoadingTimeOut) || 40000);

    const finish = (buf, chunks) => {
      if (done || this.aborted) return;
      done = true;
      clearTimeout(timer);
      const now = performance.now();
      SEG_STAT.ranges++;
      stats.loaded = stats.total = buf.byteLength;
      stats.chunkCount = chunks;
      stats.loading.first = stats.loading.first || now;
      stats.loading.end = now;
      try { segPut(url, buf.slice(0)); } catch (e) {}
      segPrefetchAround(url);
      try { callbacks.onSuccess({ url, data: buf }, stats, context, null); } catch (e) {}
    };
    const fail = (err) => {
      if (done || this.aborted) return;
      if (err && err.name === 'AbortError') {
        done = true;
        clearTimeout(timer);
        if (callbacks.onTimeout) callbacks.onTimeout(stats, context);
        return;
      }
      // Range 被拦截（老内核预检失败等）时，退回整片下载
      if (!triedFull) {
        triedFull = true;
        done = true;
        clearTimeout(timer);
        this._fullLoad(context, config, callbacks);
        return;
      }
      done = true;
      clearTimeout(timer);
      SEG_STAT.errors++;
      SEG_STAT.last = (err && err.message) || String(err);
      if (callbacks.onError) callbacks.onError({ code: 0, text: (err && err.message) || 'network', type: 'networkError' }, context, null, stats);
    };
    const fetchRange = (s, e) => fetch(url, { signal, cache: 'default', headers: { Range: 'bytes=' + s + '-' + e } });

    (async () => {
      // 第一段：同时用于判断服务端是否支持 Range
      const r0 = await fetchRange(0, SEG_RANGE_CHUNK - 1);
      if (done) return;
      if (r0.status === 200) { // 忽略 Range，返回的就是整片
        const b = await r0.arrayBuffer();
        return finish(b, 1);
      }
      if (!r0.ok && r0.status !== 206) throw new Error('HTTP ' + r0.status);
      const b0 = new Uint8Array(await r0.arrayBuffer());
      if (b0.byteLength < SEG_RANGE_CHUNK) return finish(b0.buffer.slice(0), 1);

      const parts = [b0];
      let offset = SEG_RANGE_CHUNK;
      let lastSize = b0.byteLength;
      while (lastSize >= SEG_RANGE_CHUNK && offset < SEG_RANGE_CHUNK * SEG_RANGE_MAX) {
        const jobs = [];
        for (let i = 0; i < SEG_RANGE_PARTS; i++) {
          const s = offset + i * SEG_RANGE_CHUNK;
          jobs.push(fetchRange(s, s + SEG_RANGE_CHUNK - 1));
        }
        const rs = await Promise.all(jobs);
        if (done) return;
        for (const r of rs) {
          if (r.status === 416) { lastSize = 0; continue; }
          if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status);
          const ab = await r.arrayBuffer();
          parts.push(new Uint8Array(ab));
          lastSize = ab.byteLength;
        }
        offset += SEG_RANGE_PARTS * SEG_RANGE_CHUNK;
      }
      let total = 0;
      for (const p of parts) total += p.byteLength;
      const out = new Uint8Array(total);
      let o = 0;
      for (const p of parts) { out.set(p, o); o += p.byteLength; }
      finish(out.buffer, parts.length);
    })().catch(fail);
  }
}


function parseHash() {
  const h = location.hash.replace(/^#/, '') || '/';
  const [pathPart, queryPart] = h.split('?');
  const parts = pathPart.split('/').filter(Boolean);
  const query = {};
  if (queryPart) queryPart.split('&').forEach((kv) => { const [k, v] = kv.split('='); if (k) query[decodeURIComponent(k)] = v ? decodeURIComponent(v) : ''; });
  const view = parts[0] || 'home';
  const r = { view };
  if (view === 'category') {
    r.cat = parts[1] || 'movie';
    r.sub = query.sub || 'all';
    r.pg = parseInt(query.pg, 10) || 1;
  }
  if (view === 'search') {
    r.kw = decodeURIComponent(parts[1] || '');
    r.pg = parseInt(query.pg, 10) || 1;
  }
  if (view === 'detail' || view === 'play') {
    r.source = parts[1]; r.ids = parts[2];
    if (view === 'play') { const e = parseInt(parts[3], 10); r.ep = Number.isFinite(e) ? e : 0; }
  }
  return r;
}

// ============ 工具函数 ============
function proxyImg(url) {
  if (!url) return '';
  if (!/^https?:\/\//.test(url)) return '';
  // 同域/localhost 直接用
  if (url.startsWith(location.origin)) return url;
  return '/api/proxy-img?url=' + encodeURIComponent(url);
}
function proxySeg(url) {
  if (!url) return url;
  if (!/^https?:\/\//.test(url)) return url;
  return '/api/seg?url=' + encodeURIComponent(url);
}

createApp({
  setup() {
    const route = ref(parseHash());
    const toast = ref('');
    const searchInput = ref('');

    const categories = ref([
      { key: 'movie', label: '电影', icon: '🎬' },
      { key: 'tv', label: '电视剧', icon: '📺' },
      { key: 'variety', label: '综艺', icon: '🎤' },
      { key: 'anime', label: '动漫', icon: '🌸' },
      { key: 'doc', label: '纪录片', icon: '🌍' },
    ]);
    const catLabel = (k) => (categories.value.find((c) => c.key === k) || { label: '其他' }).label;

    // 首页
    const hero = ref(null);
    const categoryRows = reactive({ movie: [], tv: [], variety: [], anime: [], doc: [] });

    // 列表（分类/搜索/历史/收藏）
    const feedList = ref([]);
    const feedLoading = ref(false);
    const feedPageCount = ref(0); // 真实总页数（后端返回的单一 type_id pagecount）
    const curPage = ref(1);
    const subCats = ref([]); // 当前大类下的子类列表（api/cats 返回）
    const curSub = ref('all'); // 当前选中的子类

    // 分页辅助：根据总页数生成页码按钮（最多显示 7 个）
    const pageButtons = computed(() => {
      const total = feedPageCount.value;
      const cur = curPage.value;
      if (total <= 1) return [];
      const arr = [];
      const maxBtns = 7;
      let start = Math.max(1, cur - Math.floor(maxBtns / 2));
      let end = Math.min(total, start + maxBtns - 1);
      start = Math.max(1, end - maxBtns + 1);
      for (let i = start; i <= end; i++) arr.push(i);
      return arr;
    });

    // 详情 / 播放
    const detail = ref(null);
    const altSources = ref([]);
    const playTime = ref(0);
    const playDuration = ref(0);
    const playRate = ref(Number(localStorage.getItem('tv_rate') || 1) || 1);
    let resumeTarget = 0;
    let autoNextTimer = null;
    let lastSaveTs = 0;
    let outroDone = false;
    // 每部剧单独记忆片头/片尾，按 source:vod_id 存在浏览器本地
    const skipCfgMap = ref((() => { try { return JSON.parse(localStorage.getItem('tv_skip_cfg') || '{}'); } catch (e) { return {}; } })());
    const skipKey = computed(() => { const d = detail.value; return d ? (d.source + ':' + d.vod_id) : ''; });
    const curSkip = computed(() => skipCfgMap.value[skipKey.value] || { intro: 0, outro: 0 });
    const altLoading = ref(false);
    const curEp = ref(0);
    const playerError = ref(false);
    let dp = null;
    let errorTries = 0;
    let probeToken = 0;
    let curPlayUrl = '';    // 当前播放的原始地址（直连用）
    let proxyTried = false; // 是否已 fallback 到代理线路
    let watchdog = null;    // 播放加载看门狗：超时未出画面则自动换线

    // hls.js 调优：控制缓冲大小，避免长时间播放内存膨胀导致卡顿
    const HLS_CONFIG = {
      enableWorker: true,
      lowLatencyMode: false,
      backBufferLength: 30,          // 只保留 30 秒已播缓冲，及时释放内存
      maxBufferLength: 60,           // 前台缓存 60 秒，抗分片延迟
      maxMaxBufferLength: 180,
      maxBufferSize: 60 * 1000 * 1000,
      maxBufferHole: 1,
      highBufferWatchdogPeriod: 1,   // 卡顿检测更快，及时恢复
      startLevel: -1,
      capLevelToPlayerSize: true,    // 按播放器尺寸限制码率，手机端更稳
      manifestLoadingMaxRetry: 6,
      manifestLoadingRetryDelay: 800,
      levelLoadingMaxRetry: 6,
      levelLoadingRetryDelay: 800,
      fragLoadingMaxRetry: 8,
      fragLoadingRetryDelay: 600,
      fragLoadingTimeOut: 40000,
      fLoader: SegRangeLoader,       // 分片改用片内多路 Range 并发下载
    };

    // 历史 / 收藏
    const history = ref(JSON.parse(localStorage.getItem('tv_history') || '[]'));
    const favorites = ref(JSON.parse(localStorage.getItem('tv_fav') || '[]'));

    function showToast(msg) { toast.value = msg; setTimeout(() => { if (toast.value === msg) toast.value = ''; }, 2200); }

    // 退出全屏后恢复页面滚动，避免全屏样式残留导致无法上下滑动
    function resetFullscreenState() {
      try {
        if (document.fullscreenElement || document.webkitFullscreenElement) return;
        document.documentElement.style.overflow = '';
        document.body.style.overflow = '';
        document.body.style.position = '';
        document.body.classList.remove('dplayer-fullscreen', 'dplayer-full-win');
        document.querySelectorAll('.dplayer-fullscreen, .dplayer-full-win').forEach((n) => {
          n.classList.remove('dplayer-fullscreen', 'dplayer-full-win');
        });
      } catch (e) {}
    }
    function attachSkipBar() {
      try {
        const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        const bar = document.getElementById('skip-bar');
        const home = document.getElementById('skip-bar-home');
        if (!bar || !home) return;
        if (fsEl) {
          if (bar.parentElement !== fsEl) fsEl.appendChild(bar);
          bar.classList.add('fs-skip-bar');
        } else {
          if (bar.parentElement !== home) home.appendChild(bar);
          bar.classList.remove('fs-skip-bar');
        }
      } catch (e) {}
    }
    ['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) => {
      document.addEventListener(ev, () => setTimeout(() => { attachSkipBar(); resetFullscreenState(); }, 50));
    });
    // 带超时与自动重试：服务休眠唤醒首次请求可能很慢，失败后自动重试而不是直接报错
    async function api(url, retries = 2) {
      let lastErr;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 90000);
          let r;
          try { r = await fetch(url, { signal: ctrl.signal }); } finally { clearTimeout(timer); }
          if (r.status === 401) { location.href = '/login.html'; return {}; }
          if (r.status >= 500) throw new Error('http ' + r.status);
          return await r.json();
        } catch (e) {
          lastErr = e;
          if (attempt < retries) await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
        }
      }
      throw lastErr;
    }
    function go(path) { location.hash = path; }

    function doSearch() {
      const kw = searchInput.value.trim();
      if (!kw) return;
      go('/search/' + encodeURIComponent(kw));
    }
    function openDetail(item) { go('/detail/' + item.source + '/' + item.vod_id); }

    function playFromDetail(i) {
      const d = detail.value;
      if (!d) return;
      go('/play/' + d.source + '/' + d.vod_id + '/' + i);
    }

    const currentEpName = computed(() => {
      const d = detail.value;
      return d && d.episodes && d.episodes[curEp.value] ? d.episodes[curEp.value].name : '';
    });

    // 首页：只拉 pg=1 就够（多源各返回 20 条，合并后远超过 24）
    async function loadHome() {
      hero.value = null;
      Object.keys(categoryRows).forEach((k) => (categoryRows[k] = []));
      try {
        const cats = ['movie', 'tv', 'variety', 'anime', 'doc'];
        const results = await Promise.allSettled(
          cats.map((c) => api('/api/list?source=all&pg=1&cat=' + c))
        );
        for (let i = 0; i < cats.length; i++) {
          const r = results[i];
          const items = r.status === 'fulfilled' ? (r.value.list || []) : [];
          const seen = new Set();
          let n = 0;
          for (const it of items) {
            const key = (it.vod_name || '') + '|' + (it.vod_id || '');
            if (seen.has(key)) continue;
            seen.add(key);
            if (n < 24) { categoryRows[cats[i]].push(it); n++; }
            if (!hero.value && it.vod_pic) hero.value = it;
          }
        }
      } catch (e) { showToast('加载失败，请刷新重试'); }
    }

    // 分类页：先加载子分类，然后带 cat+sub+pg 拉列表
    async function loadSubCats() {
      const cat = route.value.cat;
      try {
        const data = await api('/api/cats?cat=' + cat);
        if (data.code === 1) subCats.value = data.subs || [];
      } catch (_) { subCats.value = []; }
    }

    // 分类页：拉指定页（每次只拉这一页，不再无限追加）
    async function loadCategory() {
      feedLoading.value = true;
      try {
        const cat = route.value.cat;
        const sub = curSub.value === 'all' ? '' : curSub.value;
        const page = curPage.value;
        let url = '/api/list?source=all&pg=' + page + '&cat=' + cat;
        if (sub) url += '&sub=' + encodeURIComponent(sub);
        const data = await api(url);
        feedList.value = data.list || [];
        const pc = parseInt(data.pagecount, 10) || 0;
        feedPageCount.value = pc;
      } catch (e) { showToast('加载失败'); }
      feedLoading.value = false;
    }

    function gotoPage(n) {
      if (n < 1 || n > feedPageCount.value || n === curPage.value) return;
      curPage.value = n;
      // 更新 hash 以便前进/后退
      const cat = route.value.cat;
      const sub = curSub.value === 'all' ? '' : ('&sub=' + encodeURIComponent(curSub.value));
      location.hash = '/category/' + cat + '?pg=' + n + sub;
      loadCategory();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    function prevPage() { gotoPage(curPage.value - 1); }
    function nextPage() { gotoPage(curPage.value + 1); }
    function selectSub(sub) {
      curSub.value = sub;
      curPage.value = 1;
      loadCategory();
      const cat = route.value.cat;
      const s = sub === 'all' ? '' : ('&sub=' + encodeURIComponent(sub));
      location.hash = '/category/' + cat + '?pg=1' + s;
    }

    async function loadSearch() {
      feedLoading.value = true;
      try {
        const page = curPage.value;
        const data = await api('/api/list?source=all&pg=' + page + '&wd=' + encodeURIComponent(route.value.kw));
        feedList.value = data.list || [];
        feedPageCount.value = parseInt(data.pagecount, 10) || 0;
      } catch (e) { showToast('搜索失败'); }
      feedLoading.value = false;
    }

    function loadHistoryFeed() { feedList.value = [...history.value].reverse(); feedPageCount.value = 0; curPage.value = 1; }
    function loadFavFeed() { feedList.value = [...favorites.value].reverse(); feedPageCount.value = 0; curPage.value = 1; }

    // 详情
    async function loadDetail() {
      detail.value = null; altSources.value = []; curEp.value = 0; errorTries = 0;
      const r = route.value;
      try {
        const data = await api('/api/detail?source=' + r.source + '&ids=' + r.ids);
        if (data.code === 1) {
          detail.value = data.data;
          findAltSources(data.data.vod_name, r.source);
        } else showToast('加载详情失败');
      } catch (e) { showToast('加载失败'); }
    }

    async function findAltSources(title, excludeSource) {
      altLoading.value = true; altSources.value = [];
      try {
        const data = await api('/api/list?source=all&pg=1&wd=' + encodeURIComponent(title));
        const candidates = (data.list || []).filter((x) => x.source !== excludeSource && (x.vod_name || '').trim() === (title || '').trim());
        const picked = candidates.slice(0, 5);
        const details = await Promise.allSettled(picked.map((c) => api('/api/detail?source=' + c.source + '&ids=' + c.vod_id)));
        altSources.value = details.map((r) => (r.status === 'fulfilled' && r.value.code === 1 ? r.value.data : null)).filter(Boolean);
      } catch (e) { /* ignore */ }
      altLoading.value = false;
    }

    function switchAltSource(a) {
      if (!a || !a.episodes || !a.episodes.length) return;
      detail.value = a; curEp.value = 0;
      if (route.value.view === 'play') loadPlayer(a.episodes[0] && a.episodes[0].url);
    }
    function switchPlaySource(a) {
      if (!a) return;
      if (a.source === detail.value.source) return;
      if (!a.episodes || !a.episodes.length) { showToast('该线路暂无可用地址'); return; }
      detail.value = a;
      const idx = Math.min(curEp.value, Math.max(0, a.episodes.length - 1));
      curEp.value = idx;
      loadPlayer(a.episodes[idx] && a.episodes[idx].url);
    }

    // 播放器
    function destroyPlayer() { clearTimeout(watchdog); playTime.value = 0; playDuration.value = 0; segClear(); if (dp) { try { dp.destroy(); } catch (e) {} dp = null; } }

    function createDp(videoUrl) {
      if (/m3u8/i.test(videoUrl)) segLoadList(videoUrl);
      nextTick(() => {
        const el = document.getElementById('dplayer');
        if (!el) return;
        try {
          dp = new DPlayer({
            container: el,
            video: { url: videoUrl, type: 'hls' },
            pluginOptions: { hls: { ...HLS_CONFIG } },
            autoplay: true,
            theme: '#e50914',
            lang: 'zh-cn',
            preload: 'auto',
            volume: 0.8,
          });
          dp.on('error', onPlayerError);
          window.__dp = dp;
          // 看门狗：15 秒内拿不到时长/首帧，视为该线路失效，自动切换
          clearTimeout(watchdog);
          let ok = false;
          const markOk = () => { ok = true; clearTimeout(watchdog); };
          const v = dp.video;
          if (v) {
            v.addEventListener('loadedmetadata', () => {
              markOk();
              playDuration.value = isFinite(v.duration) ? v.duration : 0;
              try { v.playbackRate = playRate.value; } catch (e) {}
              let startAt = 0;
              const dur = isFinite(v.duration) ? v.duration : 0;
              if (resumeTarget > 5) startAt = resumeTarget;
              else if ((curSkip.value.intro || 0) > 3) startAt = curSkip.value.intro;
              if (startAt > 0 && dur > 0 && startAt < dur - 5) {
                try { v.currentTime = startAt; } catch (e) {}
                showToast(resumeTarget > 5 ? '已续播到 ' + fmtTime(startAt) : '已自动跳过片头');
              }
              resumeTarget = 0;
            }, { once: true });
            v.addEventListener('canplay', markOk, { once: true });
            // 跳转后立刻从目标位置往后并发预取，减少「跳过去卡一下」
            v.addEventListener('seeking', () => {
              const i = segIndexAt(v.currentTime || 0);
              if (i >= 0) segPrefetchFrom(i, SEG_PREFETCH_COUNT);
            });
            v.addEventListener('timeupdate', () => {
              playTime.value = v.currentTime || 0;
              if (Date.now() - lastSaveTs > 10000) { lastSaveTs = Date.now(); saveProgress(); }
              const outro = curSkip.value.outro || 0;
              if (outro > 0 && !outroDone && playDuration.value > outro + 5 && (playDuration.value - playTime.value) <= outro) {
                outroDone = true;
                autoSkipOutro();
              }
            });
            v.addEventListener('durationchange', () => { playDuration.value = isFinite(v.duration) ? v.duration : 0; });
            v.addEventListener('ended', () => {
              const d = detail.value;
              if (d && d.episodes && d.episodes[curEp.value + 1]) {
                showToast('即将播放下一集…');
                clearTimeout(autoNextTimer);
                autoNextTimer = setTimeout(() => playEp(curEp.value + 1), 1500);
              }
            });
          }
          watchdog = setTimeout(() => { if (!ok && dp) onPlayerError(); }, 20000);
        } catch (e) { onPlayerError(); }
      });
    }

    function loadPlayer(url) {
      if (!url) { showToast('没有可用的播放地址'); return; }
      playerError.value = false;
      curPlayUrl = url;
      proxyTried = false;
      resumeTarget = 0;
      outroDone = false;
      clearTimeout(autoNextTimer);
      destroyPlayer();
      // 源站 m3u8 / ts / AES key 均返回 Access-Control-Allow-Origin: *，优先直连
      // 走代理会破坏相对路径的 base URL（尤其 enc.key），导致无法解密、一直加载
      // 直连失败（个别源 CORS 拦截）再 fallback 到 /api/seg 代理
      createDp(url);
    }

    function tryProxyFallback() {
      if (proxyTried) return false;
      if (!curPlayUrl || !/\.m3u8($|\?)/i.test(curPlayUrl)) return false;
      proxyTried = true;
      destroyPlayer();
      createDp(proxySeg(curPlayUrl));
      return true;
    }

    function onPlayerError() {
      // 直连失败先试一次代理 fallback
      if (tryProxyFallback()) { showToast('直连受限，切换代理线路中…'); return; }
      errorTries++;
      if (errorTries > 3) { playerError.value = true; showToast('当前线路无法播放，请手动切换线路'); return; }
      const idx = altSources.value.findIndex((a) => a.episodes && a.episodes.length);
      if (idx >= 0) {
        const a = altSources.value.splice(idx, 1)[0];
        detail.value = a;
        const ei = Math.min(curEp.value, a.episodes.length - 1);
        curEp.value = ei;
        showToast('线路切换中…');
        loadPlayer(a.episodes[ei].url);
      } else {
        playerError.value = true;
      }
    }

    // 测速：直接测源站 URL（不走代理，测真实到达速度）
    async function probeSpeed(m3u8Url) {
      if (!m3u8Url) return 0;
      try {
        const r = await fetch(m3u8Url, { cache: 'no-store' });
        if (!r.ok) return 0;
        const text = await r.text();
        const lines = text.split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
        if (!lines.length) return 0;
        const base = m3u8Url.slice(0, m3u8Url.lastIndexOf('/') + 1);
        const seg = lines[0].startsWith('http') ? lines[0] : base + lines[0];
        const t0 = performance.now();
        const fr = await fetch(seg, { cache: 'no-store' });
        const buf = await fr.arrayBuffer();
        const dt = (performance.now() - t0) / 1000;
        if (dt <= 0) return 0;
        return (buf.byteLength * 8) / 1e6 / dt;
      } catch (e) { return 0; }
    }

    async function probeAndSwitchFastest() {
      if (route.value.view !== 'play') return;
      const token = ++probeToken;
      const d = detail.value;
      if (!d || !d.episodes || !d.episodes.length) return;
      const candidates = [{ detail: d, isCurrent: true }].concat(
        altSources.value.map((a) => ({ detail: a, isCurrent: false }))
      );
      const speeds = await Promise.all(candidates.map((c) => probeSpeed(c.detail.episodes[0].url)));
      if (token !== probeToken) return;
      let bestI = 0;
      for (let i = 1; i < candidates.length; i++) if (speeds[i] > speeds[bestI]) bestI = i;
      if (bestI === 0 || speeds[bestI] <= 0) return;
      if (speeds[bestI] < speeds[0] * 1.3) return;
      const a = candidates[bestI].detail;
      showToast('检测到更快线路，已切换到「' + a.sourceName + '」');
      altSources.value = altSources.value.filter((x) => x.source !== a.source);
      altSources.value.unshift(detail.value);
      detail.value = a;
      const idx = Math.min(curEp.value, Math.max(0, a.episodes.length - 1));
      curEp.value = idx;
      loadPlayer(a.episodes[idx].url);
    }

    function playEp(i) {
      const d = detail.value;
      if (!d || !d.episodes[i]) return;
      curEp.value = i;
      errorTries = 0;
      loadPlayer(d.episodes[i].url);
      saveHistory(d, i);
      location.hash = '/play/' + d.source + '/' + d.vod_id + '/' + i;
    }

    function autoSkipOutro() {
      const d = detail.value;
      if (d && d.episodes && d.episodes[curEp.value + 1]) {
        showToast('已自动跳过片尾，播放下一集');
        playEp(curEp.value + 1);
      } else {
        showToast('已自动跳过片尾');
        if (dp && playDuration.value > 0) dp.seek(Math.max(0, playDuration.value - 0.5));
      }
    }
    function setIntroPoint() {
      if (!dp || !skipKey.value) return;
      const t = Math.floor((dp.video && dp.video.currentTime) || 0);
      skipCfgMap.value = { ...skipCfgMap.value, [skipKey.value]: { ...(skipCfgMap.value[skipKey.value] || {}), intro: t } };
      localStorage.setItem('tv_skip_cfg', JSON.stringify(skipCfgMap.value));
      showToast('已记住本剧片头：前 ' + t + ' 秒');
    }
    function setOutroPoint() {
      if (!dp || !skipKey.value || !playDuration.value) return;
      const left = Math.max(1, Math.floor(playDuration.value - ((dp.video && dp.video.currentTime) || 0)));
      skipCfgMap.value = { ...skipCfgMap.value, [skipKey.value]: { ...(skipCfgMap.value[skipKey.value] || {}), outro: left } };
      localStorage.setItem('tv_skip_cfg', JSON.stringify(skipCfgMap.value));
      showToast('已记住本剧片尾：最后 ' + left + ' 秒');
    }
    function clearSkipPoints() {
      if (!skipKey.value) return;
      const m = { ...skipCfgMap.value };
      delete m[skipKey.value];
      skipCfgMap.value = m;
      localStorage.setItem('tv_skip_cfg', JSON.stringify(m));
      showToast('已清除本剧的片头片尾设置');
    }
    function retryPlay() {
      if (!curPlayUrl) return;
      playerError.value = false;
      errorTries = 0;
      proxyTried = false;
      loadPlayer(curPlayUrl);
    }

    // 历史 / 收藏
    function saveHistory(d, epIdx) {
      const old = history.value.find((x) => x.source === d.source && String(x.ids) === String(d.vod_id));
      const keepSec = old && Number(old.ep) === Number(epIdx) ? (old.sec || 0) : 0;
      const rec = {
        source: d.source, ids: d.vod_id, vod_id: d.vod_id,
        vod_name: d.vod_name, vod_pic: d.vod_pic,
        type_name: d.type_name, category: d.category, sourceName: d.sourceName,
        vod_remarks: d.vod_remarks,
        ep: epIdx, epName: (d.episodes[epIdx] && d.episodes[epIdx].name) || '',
        sec: keepSec,
        time: Date.now(),
      };
      let arr = history.value.filter((x) => !(x.source === d.source && x.ids === d.vod_id));
      arr.unshift(rec);
      if (arr.length > 60) arr = arr.slice(0, 60);
      history.value = arr;
      localStorage.setItem('tv_history', JSON.stringify(arr));
    }
    function fmtTime(s) {
      s = Math.max(0, Math.floor(s));
      const m = Math.floor(s / 60);
      const ss = s % 60;
      return m + ':' + (ss < 10 ? '0' : '') + ss;
    }
    function saveProgress() {
      const d = detail.value;
      if (!d || !dp || !dp.video) return;
      const t = Math.floor(dp.video.currentTime || 0);
      if (t < 5) return;
      const arr = history.value.slice();
      const i = arr.findIndex((x) => x.source === d.source && String(x.ids) === String(d.vod_id));
      if (i < 0) return;
      arr[i] = { ...arr[i], ep: curEp.value, sec: t, time: Date.now() };
      history.value = arr;
      localStorage.setItem('tv_history', JSON.stringify(arr));
    }
    function tryResume(d, idx) {
      if (!d) return;
      const rec = history.value.find((x) => x.source === d.source && String(x.ids) === String(d.vod_id));
      resumeTarget = (rec && Number(rec.ep) === Number(idx) && rec.sec && rec.sec > 30) ? rec.sec : 0;
    }
    const RATE_STEPS = [1, 1.25, 1.5, 2, 0.75];
    function cycleRate() {
      const i = RATE_STEPS.indexOf(playRate.value);
      playRate.value = RATE_STEPS[(i + 1) % RATE_STEPS.length];
      localStorage.setItem('tv_rate', String(playRate.value));
      if (dp && dp.video) { try { dp.video.playbackRate = playRate.value; } catch (e) {} }
      showToast('播放速度 ' + playRate.value + 'x');
    }
    function isFav(d) { return favorites.value.some((x) => x.source === d.source && x.ids === d.vod_id); }    function toggleFav(d) {
      if (isFav(d)) {
        favorites.value = favorites.value.filter((x) => !(x.source === d.source && x.ids === d.vod_id));
        showToast('已取消收藏');
      } else {
        favorites.value.unshift({
          source: d.source, ids: d.vod_id, vod_id: d.vod_id,
          vod_name: d.vod_name, vod_pic: d.vod_pic,
          type_name: d.type_name, category: d.category, sourceName: d.sourceName,
          vod_remarks: d.vod_remarks,
        });
        showToast('已加入收藏');
      }
      localStorage.setItem('tv_fav', JSON.stringify(favorites.value));
    }

    // 播放页
    async function loadPlay() {
      const r = route.value;
      errorTries = 0; playerError.value = false;
      const sameTitle = detail.value && detail.value.source === r.source && String(detail.value.vod_id) === String(r.ids);
      if (sameTitle) {
        const idx = Math.min(Number.isInteger(r.ep) ? r.ep : 0, Math.max(0, detail.value.episodes.length - 1));
        curEp.value = idx;
        loadPlayer(detail.value.episodes[idx] && detail.value.episodes[idx].url);
        tryResume(detail.value, idx);
        return;
      }
      detail.value = null; altSources.value = [];
      curEp.value = Number.isInteger(r.ep) ? r.ep : 0;
      try {
        const data = await api('/api/detail?source=' + r.source + '&ids=' + r.ids);
        if (data.code === 1) {
          detail.value = data.data;
          findAltSources(data.data.vod_name, r.source).then(() => probeAndSwitchFastest());
          const idx = Math.min(curEp.value, Math.max(0, data.data.episodes.length - 1));
          curEp.value = idx;
          saveHistory(data.data, idx);
          loadPlayer(data.data.episodes[idx] && data.data.episodes[idx].url);
          tryResume(data.data, idx);
        } else showToast('加载失败');
      } catch (e) { showToast('加载失败'); }
    }

    watch(route, async (r) => {
      destroyPlayer();
      if (r.view === 'home') loadHome();
      else if (r.view === 'category') {
        // 同步 hash 里的 sub/pg 到状态
        curSub.value = r.sub || 'all';
        curPage.value = r.pg || 1;
        feedList.value = [];
        feedPageCount.value = 0;
        await loadSubCats();
        loadCategory();
      } else if (r.view === 'search') {
        curPage.value = r.pg || 1;
        feedList.value = [];
        feedPageCount.value = 0;
        loadSearch();
      } else if (r.view === 'history') loadHistoryFeed();
      else if (r.view === 'favorites') loadFavFeed();
      else if (r.view === 'detail') loadDetail();
      else if (r.view === 'play') loadPlay();
    }, { immediate: true });

    let internalNav = 0;
    window.addEventListener('hashchange', () => { internalNav++; route.value = parseHash(); window.scrollTo(0, 0); });
    function goBack() {
      const r = route.value;
      if (internalNav > 0 && window.history.length > 1) { window.history.back(); return; }
      if (r.view === 'play') { location.hash = '/detail/' + r.source + '/' + r.ids; return; }
      location.hash = '/';
    }
    onUnmounted(() => destroyPlayer());

    return {
      route, toast, searchInput, categories, catLabel,
      hero, categoryRows,
      feedList, feedLoading, curPage, feedPageCount, pageButtons,
      subCats, curSub, selectSub, gotoPage, prevPage, nextPage,
      detail, altSources, altLoading, curEp, playerError, currentEpName,
      playTime, playDuration, retryPlay,
      playRate, cycleRate,
      curSkip, setIntroPoint, setOutroPoint, clearSkipPoints, goBack,
      doSearch, openDetail, playFromDetail, playEp,
      toggleFav, isFav, switchAltSource, switchPlaySource,
      history, favorites,
      proxyImg,
    };
  },
}).mount('#app');
