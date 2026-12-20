/*
 * 抖音指数「人群分析」自动提取脚本（注入到 creator.douyin.com 页面内运行）。
 *
 * 支持四种页型（detectPage 按 URL 识别）：
 *   关键词 /analysis?keyword=… 、话题 /analysis?topic=…（结构相同：地域/年龄/性别/内容浏览）
 *   达人   /daren/detail?uid=…（粉丝分析：地域/年龄/性别/手机品牌/手机价格，无内容浏览）
 *   视频   /videoanalysis?id=…（观众分析：地域/年龄/性别/内容浏览）
 * 区块按页面实际存在探测，不硬编码清单；缺失区块自动跳过。
 *
 * 2026-12 改版适配（本版核心变化）：
 *   1) 「地域分布」不再是 DOM 表格，而是「省份 / 城市级别 / 城市」三张地图卡片，
 *      数值只存在于悬停 tooltip 与组件数据里；
 *   2) 年龄 / 地域 / 兴趣的 tooltip 改为 React 卡片：先「占比 X% / TGI Y」，名称在最后一行，
 *      旧脚本「名称在前」的正则全部匹配不到；
 *   3) 兴趣子类不再需要点柱子下钻，父类数据里直接带 child_list；
 *   4) 页面数据在 React 组件的 props / hooks 里是完整且带精度的（省份/城市/年龄/性别/兴趣），
 *      地图与 tooltip 只是它的渲染结果。
 *
 * 因此采集分三层，逐层降级：
 *   A. React 数据层（首选）：从区块标题元素沿 Fiber 向上，读 props / hooks 中的原始数组；
 *   B. DOM 层：达人页仍有「排名表」，性别分布仍是 DOM 文本；
 *   C. canvas 层：对图表派发合成 mousemove，读取 tooltip 文本（新版卡片式解析）。
 *
 * 结果通过 window.DyBridge.onResult(json) 回传给原生侧。
 * 本脚本可重复执行：window.__dyRun() 由原生侧「开始抓取」按钮手动触发；
 * 注入后 watcher 只负责探测页面就绪状态并回传提示，不会自动跑。
 */
(function () {
  if (window.__dyInjected) return;
  window.__dyInjected = true;

  var TITLES = ['地域分布', '年龄分布', '性别分布', '用户内容浏览分布', '手机品牌分布', '手机价格分布'];
  // 新版地域是「省份 / 城市级别 / 城市」三张地图卡片，没有「地域分布」字样，
  // 这三个标题用于定位地域卡片的公共祖先（探测顺序：城市级别最不容易误命中）。
  var REGION_TITLES = ['城市级别', '省份', '城市'];
  // 地域维度：canvas 兜底路径按「城市 → 城市级别 → 省份」切换页签（城市维度信息量最大）；
  // React 数据层命中时不切页签，按数据里实际存在的维度输出。
  var REGION_TABS = ['城市', '城市级别', '省份'];
  // 性别区块容器内的文本（供诊断快照回传）。
  var lastGenderBoxText = '';
  // 用户内容浏览分布区的采集概况（主标签数），供诊断快照回传。
  var lastBrowsingTabs = '';
  // 当前页名（关键词 / 达人昵称 / 视频标题），用于在多关键词对比时优先取主关键词的数据。
  var pageNameHint = '';

  // 34 个省级行政区。接口里既有「广东」这种短名，也有「广东省 / 内蒙古自治区」这种全名，两种都收。
  var PROVINCES = {};
  (function () {
    var short = ('北京 天津 上海 重庆 河北 山西 辽宁 吉林 黑龙江 江苏 浙江 安徽 福建 江西 山东 河南 ' +
      '湖北 湖南 广东 海南 四川 贵州 云南 陕西 甘肃 青海 台湾 内蒙古 广西 西藏 宁夏 新疆 香港 澳门').split(' ');
    var full = {
      '内蒙古': '内蒙古自治区', '广西': '广西壮族自治区', '西藏': '西藏自治区',
      '宁夏': '宁夏回族自治区', '新疆': '新疆维吾尔自治区',
      '香港': '香港特别行政区', '澳门': '澳门特别行政区'
    };
    for (var i = 0; i < short.length; i++) {
      var p = short[i];
      PROVINCES[p] = 1;
      if (full[p]) PROVINCES[full[p]] = 1;
      else if (p === '北京' || p === '天津' || p === '上海' || p === '重庆') PROVINCES[p + '市'] = 1;
      else PROVINCES[p + '省'] = 1;
    }
  })();
  var CITY_LEVELS = {};
  ('一线城市 新一线城市 二线城市 三线城市 四线城市 五线城市').split(' ')
    .forEach(function (c) { CITY_LEVELS[c] = 1; });
  var AGE_RE = /^\d{1,2}\s*[-~—至]\s*\d{1,2}(?:岁)?$|^\d{1,2}后$|^\d{1,2}岁(?:以上|以下)?$|^\d{1,2}\+$/;
  var PRICE_RE = /元|以下|以上|^\d{3,5}\s*[-~—]\s*\d{3,5}$/;

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function bridge(name, payload) {
    try {
      if (window.DyBridge && typeof window.DyBridge[name] === 'function') {
        window.DyBridge[name](payload);
      }
    } catch (e) { /* 原生桥不可用时静默忽略（例如在桌面浏览器里调试） */ }
  }

  function flatText(s) {
    return String(s == null ? '' : s).replace(/\s+/g, '');
  }

  function textOf(el) {
    return el ? String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  // ---------- 区块标题定位 ----------
  // 用 TreeWalker 只扫「文本节点」：标题文字本身所在的文本节点就是「地域分布」这类纯文字。
  function findTitleMarks() {
    var marks = [];
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    var node;
    while ((node = walker.nextNode())) {
      var s = flatText(node.nodeValue);
      if (!s || s.length > 20) continue;
      for (var t = 0; t < TITLES.length; t++) {
        if (s.indexOf(TITLES[t]) < 0) continue;
        var el = node.parentElement;
        if (el) {
          var r;
          try { r = el.getBoundingClientRect(); } catch (e) { r = null; }
          if (r && (r.width > 0 || r.height > 0)) {
            marks.push({ t: TITLES[t], top: r.top, cx: r.left + r.width / 2 });
          }
        }
        break;
      }
    }
    return marks;
  }

  // 找「标题文本」所在的元素（精确匹配优先，兼容标题后带图标说明的写法）。
  function findTitleEl(names) {
    var list = names || TITLES;
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    var node;
    while ((node = walker.nextNode())) {
      var s = flatText(node.nodeValue);
      if (!s || s.length > 20) continue;
      for (var i = 0; i < list.length; i++) {
        var w = list[i];
        if (s === w || (s.indexOf(w) === 0 && s.length <= w.length + 1)) {
          if (node.parentElement) return node.parentElement;
        }
      }
    }
    return null;
  }

  // 取「位于图表上方的最近标题」。年龄分布与性别分布是左右并排的两个卡片，
  // 同高时再用「水平中心距离」择优，避免把年龄图表误判成性别。
  function sectionFor(el, marks) {
    var er = el.getBoundingClientRect();
    var et = er.top + 2;
    var ecx = er.left + er.width / 2;
    var best = null, bt = -1e9, bd = Infinity;
    for (var i = 0; i < marks.length; i++) {
      var m = marks[i];
      if (m.top > et) continue;                       // 只看图表上方的标题
      var d = Math.abs(m.cx - ecx);
      var higher = m.top > bt + 2;                    // 明显更高的标题优先
      var sameLevelCloser = Math.abs(m.top - bt) <= 2 && d < bd;
      if (higher || sameLevelCloser) {
        if (higher) bt = m.top;
        bd = d;
        best = m.t;
      }
    }
    return best;
  }

  // ==================== A. React 数据层（新版页面首选） ====================

  var FIBER_KEY = null;

  // React 17 把 Fiber 挂在 DOM 节点的 __reactFiber$xxx 上（16 是 __reactInternalInstance$）。
  function findFiberKey() {
    if (FIBER_KEY !== null) return FIBER_KEY;
    FIBER_KEY = '';
    var roots = [document.body, document.documentElement];
    var i, j, ks;
    for (i = 0; i < roots.length; i++) {
      if (!roots[i]) continue;
      ks = Object.keys(roots[i]);
      for (j = 0; j < ks.length; j++) {
        if (ks[j].indexOf('__reactFiber$') === 0 || ks[j].indexOf('__reactInternalInstance$') === 0) {
          FIBER_KEY = ks[j];
          return FIBER_KEY;
        }
      }
    }
    // body 可能是非 React 容器（garfish 外壳），退而在常见节点上探测一次。
    var probe = document.querySelectorAll('div, span, button, section');
    for (i = 0; i < probe.length && i < 600; i++) {
      ks = Object.keys(probe[i]);
      for (j = 0; j < ks.length; j++) {
        if (ks[j].indexOf('__reactFiber$') === 0 || ks[j].indexOf('__reactInternalInstance$') === 0) {
          FIBER_KEY = ks[j];
          return FIBER_KEY;
        }
      }
    }
    return FIBER_KEY;
  }

  function fiberOf(el) {
    var k = findFiberKey();
    return k && el ? el[k] : null;
  }

  function cleanName(s) {
    return String(s == null ? '' : s)
      .replace(/[（(]\s*排名\s*\d+\s*[)）]/g, '')
      .replace(/点击查看兴趣详情/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isRowObj(o) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
    if (typeof o.name_zh !== 'string' && typeof o.name !== 'string') return false;
    return ('value' in o) || ('rate' in o) || ('ratio' in o) || ('tgi' in o);
  }

  // 一维数据数组：[{name_zh, value, tgi, child_list?}, …]
  function rowsOf(v) {
    if (!Array.isArray(v) || !v.length) return null;
    var hit = 0, n = Math.min(v.length, 6);
    for (var i = 0; i < n; i++) if (isRowObj(v[i])) hit++;
    return hit >= Math.min(2, v.length) ? v : null;
  }

  // 多关键词时数据是 { 关键词id: [rows] }，优先取当前页名对应的那一个。
  function pickIdMap(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    var keys = Object.keys(v), best = null;
    for (var i = 0; i < keys.length; i++) {
      var rows = rowsOf(v[keys[i]]);
      if (!rows || !rows.length) continue;
      if (pageNameHint && keys[i] === pageNameHint) return rows;
      if (!best) best = rows;
    }
    return best;
  }

  // 占比统一成「12.34%」：接口里 value 是 0~1 的小数，个别字段直接给百分比字符串。
  function toRatio(r) {
    if (!r || typeof r !== 'object') return '';
    var v = (r.rate !== undefined && r.rate !== null) ? r.rate
      : (r.ratio !== undefined && r.ratio !== null) ? r.ratio : r.value;
    if (v === undefined || v === null || v === '') return '';
    if (typeof v === 'string') {
      var s = v.replace(/\s+/g, '');
      var m = s.match(/(-?[\d,.]+)\s*%/);
      if (m) return m[1].replace(/,/g, '') + '%';
      v = parseFloat(s);
      if (!isFinite(v)) return '';
    }
    if (typeof v !== 'number' || !isFinite(v)) return '';
    var pct = v <= 1.0000001 ? v * 100 : v;
    return trimNum(pct, 2) + '%';
  }

  function toTgi(v) {
    if (v === undefined || v === null || v === '' || v === '--') return '';
    if (typeof v === 'string') {
      var s = v.replace(/,/g, '').trim();
      if (s === '--' || s === '') return '';
      v = parseFloat(s);
      if (!isFinite(v)) return '';
    }
    if (typeof v !== 'number' || !isFinite(v)) return '';
    return trimNum(v, 2);
  }

  function trimNum(n, digits) {
    var s = Number(n).toFixed(digits);
    if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s;
  }

  // 归一化成 CSV 行；child_list 里的二级类目紧跟父类之后输出，父类名写进 parent。
  function normalizeRows(rows) {
    var out = [], seen = Object.create(null);
    if (!rows || !rows.length) return out;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (!isRowObj(r)) continue;
      var name = cleanName(r.name_zh || r.name);
      if (!name) continue;
      if (name === 'male') name = '男性';
      else if (name === 'female') name = '女性';
      var ratio = toRatio(r);
      var tgi = toTgi(r.tgi !== undefined ? r.tgi : r.TGI);
      if (!ratio && !tgi) continue;
      var key = name + '|' + ratio + '|' + tgi;
      if (seen[key]) continue;
      seen[key] = 1;
      out.push({ name: name, ratio: ratio, tgi: tgi });
      var kids = r.child_list || r.children;
      if (Array.isArray(kids)) {
        for (var k = 0; k < kids.length; k++) {
          var kr = kids[k];
          if (!kr || typeof kr !== 'object') continue;
          var kn = cleanName(kr.name_zh || kr.name);
          if (!kn || kn === name) continue;
          var kratio = toRatio(kr), ktgi = toTgi(kr.tgi);
          if (!kratio && !ktgi) continue;
          var kkey = kn + '|' + kratio + '|' + ktgi;
          if (seen[kkey]) continue;
          seen[kkey] = 1;
          out.push({ name: kn, ratio: kratio, tgi: ktgi, parent: name });
        }
      }
    }
    return out;
  }

  // 按类目名判断这批数据属于哪个维度（省份 / 城市级别 / 年龄 / 性别 / 兴趣）。
  function classifyRows(rows) {
    if (!rows || !rows.length) return '';
    var n = Math.min(rows.length, 8);
    var score = { province: 0, cityLevel: 0, age: 0, gender: 0, interest: 0, city: 0 };
    for (var i = 0; i < n; i++) {
      var o = rows[i];
      var nm = cleanName(o && (o.name_zh || o.name));
      if (!nm) continue;
      if (PROVINCES[nm]) score.province++;
      if (CITY_LEVELS[nm]) score.cityLevel++;
      if (AGE_RE.test(nm)) score.age++;
      if (nm === '男性' || nm === '女性' || nm === 'male' || nm === 'female') score.gender++;
      if (o && o.child_list && o.child_list.length) score.interest++;
      if (/市$|州$|盟$|地区$/.test(nm)) score.city++;
    }
    var order = ['province', 'cityLevel', 'age', 'gender', 'interest', 'city'];
    var best = '', bestN = 0;
    for (var d = 0; d < order.length; d++) {
      if (score[order[d]] > bestN) { bestN = score[order[d]]; best = order[d]; }
    }
    // 至少一半样本符合才认，避免把手机品牌之类的数据误判成地域。
    return bestN * 2 >= n ? best : '';
  }

  var DIM_KEYS = [
    ['province', ['province', 'provinceData', 'Province']],
    ['cityLevel', ['yuntu_city_level', 'yuntuCityData', 'CityLabel']],
    ['city', ['city', 'cityData', 'City']],
    ['provinceCity', ['province_city', 'provinceCity']],
    ['age', ['age', 'Age']],
    ['gender', ['gender', 'Gender']],
    ['interest', ['douyin_interest_category', 'toutiao_interest_category', 'interest', 'Interest']],
    ['brand', ['DeviceBrand', 'deviceBrand']],
    ['price', ['DevicePrice', 'devicePrice']]
  ];

  // 达人页粉丝数据是 JSON 字符串字段：Province / City / CityLabel / Age / Gender / DeviceBrand / DevicePrice，
  // 对应的 TGI 在 xxx_Tgi 字段里，按 name 合并。
  function parseFansData(f, found) {
    if (!f || typeof f !== 'object') return;
    var MAP = [
      ['province', 'Province'], ['city', 'City'], ['cityLevel', 'CityLabel'],
      ['age', 'Age'], ['gender', 'Gender'], ['brand', 'DeviceBrand'], ['price', 'DevicePrice']
    ];
    for (var i = 0; i < MAP.length; i++) {
      var dim = MAP[i][0], key = MAP[i][1];
      if (found[dim]) continue;
      var base = f[key];
      if (typeof base !== 'string' || base.charAt(0) !== '[') continue;
      var arr;
      try { arr = JSON.parse(base); } catch (e) { continue; }
      if (!Array.isArray(arr) || !arr.length) continue;
      var tgiMap = Object.create(null);
      try {
        var tgiArr = JSON.parse(f[key + '_Tgi'] || '[]');
        for (var t = 0; t < tgiArr.length; t++) {
          if (tgiArr[t] && tgiArr[t].name !== undefined) tgiMap[tgiArr[t].name] = tgiArr[t].value;
        }
      } catch (e2) { /* TGI 缺失时留空 */ }
      var rows = [];
      for (var j = 0; j < arr.length; j++) {
        var o = arr[j];
        if (!o || typeof o !== 'object') continue;
        rows.push({ name: o.name, value: o.value, tgi: tgiMap[o.name] });
      }
      if (rows.length) found[dim] = rows;
    }
  }

  var GENERIC_LIMIT = 24;

  function harvestObj(o, found, generic, gSeen) {
    if (!o || typeof o !== 'object' || o.$$typeof) return;
    // 达人页的粉丝数据整体对象（Province / City / Gender… 都是 JSON 字符串）
    if (typeof o.Province === 'string' && typeof o.City === 'string' && typeof o.Gender === 'string') {
      parseFansData(o, found);
    }
    // 已知维度键（新版关键词页直接把 province / city / age … 挂在 hooks 里）
    for (var d = 0; d < DIM_KEYS.length; d++) {
      var dim = DIM_KEYS[d][0];
      if (found[dim]) continue;
      var keys = DIM_KEYS[d][1];
      for (var k = 0; k < keys.length; k++) {
        var val = o[keys[k]];
        if (val === undefined || val === null) continue;
        var rows = rowsOf(val) || pickIdMap(val);
        if (rows && rows.length) { found[dim] = rows; offerRows(found, rows); break; }
      }
    }
    if (o.fansData) parseFansData(o.fansData, found);

    // 其余顶层键里形如「数据数组」的值都收进候选池，按区块锚点就近匹配。
    var ks;
    try { ks = Object.keys(o); } catch (e) { return; }
    for (var i = 0; i < ks.length && i < 48; i++) {
      var key = ks[i];
      if (key === 'children' || key === '$$typeof' || key === 'fansData') continue;
      var v = o[key];
      if (!v || typeof v !== 'object') continue;
      var rs = Array.isArray(v) ? rowsOf(v) : pickIdMap(v);
      if (!rs || !rs.length) continue;
      if (gSeen.indexOf(rs) >= 0) continue;
      if (generic.length >= GENERIC_LIMIT) break;
      gSeen.push(rs);
      generic.push({ key: key, rows: rs });
      offerRows(found, rs);
    }
  }

  // hooks 链表：useState 的 memoizedState 就是值，useMemo 是 [值, 依赖]。
  function harvestHooks(head, found, generic, gSeen) {
    var h = head, guard = 0;
    while (h && typeof h === 'object' && 'next' in h && guard++ < 160) {
      var v = h.memoizedState;
      if (Array.isArray(v) && v.length === 2 && Array.isArray(v[1])) v = v[0];
      if (v && typeof v === 'object' && !v.$$typeof) {
        harvestObj(v, found, generic, gSeen);
        var rows = Array.isArray(v) ? rowsOf(v) : pickIdMap(v);
        if (rows && rows.length) {
          offerRows(found, rows);
          if (gSeen.indexOf(rows) < 0 && generic.length < GENERIC_LIMIT) {
            gSeen.push(rows);
            generic.push({ key: 'hook', rows: rows });
          }
        }
      }
      h = h.next;
    }
  }

  // 从某个 DOM 节点沿 Fiber 向上收集数据（最多 maxUp 层组件）。
  function harvestFrom(el, maxUp) {
    var found = {}, generic = [], gSeen = [];
    var f = fiberOf(el), depth = 0;
    while (f && depth++ < (maxUp || 60)) {
      try {
        harvestObj(f.memoizedProps, found, generic, gSeen);
        var st = f.memoizedState;
        if (st && typeof st === 'object' && 'next' in st) harvestHooks(st, found, generic, gSeen);
        else harvestObj(st, found, generic, gSeen);
      } catch (e) { /* 单个组件解析失败不影响其它层 */ }
      f = f.return;
    }
    return { found: found, generic: generic };
  }

  function rowsMatch(rows, test) {
    if (!rows || !rows.length) return false;
    var n = Math.min(rows.length, 8), hit = 0;
    for (var i = 0; i < n; i++) if (test(rows[i])) hit++;
    return hit * 2 >= n;
  }

  // 无论数据来自哪个键，只要类目名特征明确就归入对应维度（生产包变量名被压缩成 m/v/_，
  // 只靠键名认不出 age / gender / interest，必须靠内容特征补一次）。
  function offerRows(found, rows) {
    if (!rows || !rows.length) return;
    var cls = classifyRows(rows);
    if (cls && !found[cls]) found[cls] = rows;
  }

  function isAgeRow(r) { return r && AGE_RE.test(cleanName(r.name_zh || r.name)); }
  function isGenderRow(r) {
    var n = cleanName(r && (r.name_zh || r.name));
    return n === '男性' || n === '女性' || n === 'male' || n === 'female';
  }
  function isInterestRow(r) { return !!(r && r.child_list && r.child_list.length); }
  function isPriceRow(r) { return r && PRICE_RE.test(cleanName(r.name_zh || r.name)); }

  // 在某个区块锚点附近按「维度键 → 就近候选 → 内容特征」三级挑选数据。
  function harvestSection(anchor, dim, test) {
    if (!anchor) return [];
    var g = harvestFrom(anchor, 45);
    if (dim && g.found[dim] && g.found[dim].length) return g.found[dim];
    for (var i = 0; i < g.generic.length; i++) {
      if (test && rowsMatch(g.generic[i].rows, test)) return g.generic[i].rows;
    }
    if (!test && g.generic.length) return g.generic[0].rows;
    return [];
  }

  // 整页 React 数据：优先从「年龄分布」标题向上（关键词页会一路上溯到承载全部画像数据的父组件）。
  function reactExtract() {
    var res = { fiber: !!findFiberKey(), found: {}, generic: [] };
    if (!res.fiber) return res;
    var anchor = findTitleEl(['年龄分布']) || findTitleEl(['性别分布'])
      || findTitleEl(REGION_TITLES) || document.querySelector('canvas');
    if (!anchor) { res.fiber = false; return res; }
    var g = harvestFrom(anchor, 90);
    res.found = g.found;
    res.generic = g.generic;
    return res;
  }

  // 把 React 数据填进 sections（仅填有数据的区块，空值留给后续兜底）。
  function applyReact(sections, rx) {
    if (!rx || !rx.fiber) return;
    var d = rx.found || {};

    // 地域：省份 / 城市级别 / 城市（新版三张地图）。
    // 全局 hook 里的数据可能认不出「城市」（类目名没有「市」后缀），
    // 所以再从地域卡片标题向上抓一次：那里能拿到 cityData / yuntuCityData / province_city 这些显式键。
    var rg = {};
    var regionAnchor = findTitleEl(['城市级别']) || findTitleEl(['省份']) || findTitleEl(['地域分布']);
    if (regionAnchor) {
      var rgh = harvestFrom(regionAnchor, 55);
      rg = rgh.found || {};
      if (d.province) rg.province = d.province;
      if (d.cityLevel) rg.cityLevel = d.cityLevel;
      if (d.city) rg.city = d.city;
      if (d.provinceCity) rg.provinceCity = d.provinceCity;
    } else {
      rg = d;
    }
    var region = {};
    if (rg.province && rg.province.length) region['省份'] = normalizeRows(rg.province);
    if (rg.cityLevel && rg.cityLevel.length) region['城市级别'] = normalizeRows(rg.cityLevel);
    if (rg.city && rg.city.length) region['城市'] = normalizeRows(rg.city);
    else if (rg.provinceCity && rg.provinceCity.length) region['城市'] = normalizeRows(rg.provinceCity);
    if (Object.keys(region).length) sections['地域分布'] = region;

    if (d.age && d.age.length) sections['年龄分布'] = normalizeRows(d.age);
    if (d.gender && d.gender.length) sections['性别分布'] = normalizeRows(d.gender);
    if (d.interest && d.interest.length) sections['用户内容浏览分布'] = normalizeRows(d.interest);
    if (d.brand && d.brand.length) sections['手机品牌分布'] = normalizeRows(d.brand);
    if (d.price && d.price.length) sections['手机价格分布'] = normalizeRows(d.price);

    // 达人页：数据分散在各区块组件自己的 hooks 里，按区块标题就近再抓一遍。
    if (!sections['年龄分布']) {
      var age = harvestSection(findTitleEl(['年龄分布']), 'age', isAgeRow);
      if (age.length) sections['年龄分布'] = normalizeRows(age);
    }
    if (!sections['性别分布']) {
      var gender = harvestSection(findTitleEl(['性别分布']), 'gender', isGenderRow);
      if (gender.length) sections['性别分布'] = normalizeRows(gender);
    }
    if (!sections['用户内容浏览分布']) {
      var it = harvestSection(findTitleEl(['用户内容浏览分布']), 'interest', isInterestRow);
      if (it.length) sections['用户内容浏览分布'] = normalizeRows(it);
    }
    if (!sections['手机品牌分布']) {
      var brand = harvestSection(findTitleEl(['手机品牌分布']), 'brand', null);
      if (brand.length) sections['手机品牌分布'] = normalizeRows(brand);
    }
    if (!sections['手机价格分布']) {
      var price = harvestSection(findTitleEl(['手机价格分布']), 'price', isPriceRow);
      if (price.length) sections['手机价格分布'] = normalizeRows(price);
    }
    if (!sections['地域分布']) {
      var rg = harvestSection(findTitleEl(['地域分布']), '', null);
      if (rg.length) {
        var out = {};
        var cls = classifyRows(rg);
        if (cls === 'province') out['省份'] = normalizeRows(rg);
        else if (cls === 'cityLevel') out['城市级别'] = normalizeRows(rg);
        else out['城市'] = normalizeRows(rg);
        sections['地域分布'] = out;
      }
    }
  }

  // ==================== B. DOM 层（排名表 / 性别文本） ====================

  // 地域表格（达人页仍有）：排名 / 省份(城市级别/城市) / 分布占比 / TGI指数
  function parseRegionTable(lines) {
    var start = -1;
    for (var i = 0; i < lines.length; i++) {
      if (flatText(lines[i]) === '排名') { start = i; break; }
    }
    if (start < 0) return [];
    var j = start + 1;
    var headers = ['省份', '城市级别', '城市', '分布占比', 'TGI指数', '占比', 'TGI', '排名'];
    while (j < lines.length && headers.indexOf(flatText(lines[j])) >= 0) j++;
    var rows = [];
    while (j + 2 < lines.length) {
      var rank = flatText(lines[j]);
      if (!/^\d+$/.test(rank)) break;
      var name = String(lines[j + 1] || '').trim();
      if (!name) break;
      var ratio = String(lines[j + 2] || '').trim();
      if (!/%$/.test(ratio)) {
        // 兼容「占比」与「TGI」之间有额外列/换行的写法
        if (j + 3 < lines.length && /%$/.test(String(lines[j + 3] || '').trim())) {
          ratio = String(lines[j + 3] || '').trim();
          j += 1;
        } else break;
      }
      var tgi = String(lines[j + 3] || '').trim();
      if (!/^-?[\d,.]+$/.test(tgi)) tgi = '';
      rows.push({ name: cleanName(name), ratio: ratio.replace(/,/g, ''), tgi: tgi.replace(/,/g, '') });
      j += 4;
    }
    return rows;
  }

  // 性别分布：新版是「男性 / 占比 / 12% / TGI / 100」的 DOM 文本。
  function extractGender() {
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    var node, titleEl = null;
    while ((node = walker.nextNode())) {
      var s = flatText(node.nodeValue);
      if (!s || s.length > 20) continue;
      if (s === '性别分布' && node.parentElement) { titleEl = node.parentElement; break; }
    }
    var box = titleEl;
    if (box) {
      var cur = titleEl, depth = 0;
      while (cur && cur !== document.body && depth < 10) {
        var flatTest = flatText(cur.innerText);
        var hasCanvas = cur.querySelector('.lightcharts-container canvas') != null;
        var hasBothGender = flatTest.indexOf('男性') >= 0 && flatTest.indexOf('女性') >= 0;
        var hasRatio = /占比\d+(?:\.\d+)?%/.test(flatTest) || /男性\d+(?:\.\d+)?%|女性\d+(?:\.\d+)?%/.test(flatTest);
        if (hasCanvas || (hasBothGender && hasRatio)) break;
        cur = cur.parentElement;
        depth++;
      }
      box = cur;
    }
    if (!box) {
      var mLab = null, fLab = null;
      var all = document.querySelectorAll('*');
      for (var i = 0; i < all.length; i++) {
        var e = all[i];
        var st = flatText(e.textContent);
        if (!st || st.length > 10) continue;
        if (!mLab && st.indexOf('男性') >= 0) mLab = e;
        if (!fLab && st.indexOf('女性') >= 0) fLab = e;
        if (mLab && fLab) break;
      }
      box = (mLab && fLab) ? nearestCommon(mLab, fLab) : document.body;
    }

    var flat = flatText(box && box.innerText);
    if (!flat) flat = flatText(document.body.innerText);
    lastGenderBoxText = flat.slice(0, 300);

    // 新版与旧版压平后都能命中的两种顺序：男性占比12%TGI100 / 男性 12% TGI 100
    var out = [];
    var names = ['男性', '女性'];
    for (var k = 0; k < names.length; k++) {
      var nm = names[k];
      var m = flat.match(new RegExp(nm + '占比(-?\\d+(?:\\.\\d+)?)%TGI(-?\\d+(?:\\.\\d+)?|--)'));
      if (!m) m = flat.match(new RegExp(nm + '\\s*(-?\\d+(?:\\.\\d+)?)\\s*%\\s*TGI\\s*(-?\\d+(?:\\.\\d+)?|--)'));
      if (!m) m = flat.match(new RegExp(nm + '占比(-?\\d+(?:\\.\\d+)?)%'));
      if (m) out.push({ name: nm, ratio: m[1] + '%', tgi: (m[2] && m[2] !== '--') ? m[2] : '' });
    }
    if (out.length) return out;

    // 兜底：按行结构解析（男性 / 占比 / 12% / TGI / 100 各占一行）
    var lines = ((box && box.innerText) || document.body.innerText || '')
      .split('\n').map(function (t) { return t.trim(); }).filter(Boolean);
    for (var x = 0; x < names.length; x++) {
      var idx = -1;
      for (var d = 0; d < lines.length; d++) {
        if (lines[d].indexOf(names[x]) === 0) { idx = d; break; }
      }
      if (idx < 0) continue;
      var ratio = '', tgi = '';
      for (var j = idx; j < Math.min(lines.length, idx + 8); j++) {
        var t = lines[j];
        if (!ratio && /(\d+(?:\.\d+)?)%/.test(t)) ratio = t.match(/(\d+(?:\.\d+)?)%/)[1] + '%';
        if (!tgi && tgi === '' && /^TGI$/i.test(t) && j + 1 < lines.length) {
          if (/^-?[\d,.]+$/.test(lines[j + 1])) tgi = lines[j + 1].replace(/,/g, '');
        }
      }
      if (ratio || tgi) out.push({ name: names[x], ratio: ratio, tgi: tgi });
    }
    return out;
  }

  function nearestCommon(a, b) {
    var chain = [];
    for (var x = a; x; x = x.parentElement) chain.push(x);
    for (var y = b; y; y = y.parentElement) {
      if (chain.indexOf(y) >= 0) return y;
    }
    return document.body;
  }

  // ==================== C. canvas / tooltip 层 ====================

  // 收集页面上的图表：只认 lightcharts 画布，并为其找到 tooltip 层。
  function getCharts(marks) {
    marks = marks || findTitleMarks();
    var out = [];
    var canvases = document.querySelectorAll('canvas');
    var seen = [];
    for (var i = 0; i < canvases.length; i++) {
      var canvas = canvases[i];
      var holder = null;
      var cur = canvas;
      for (var up = 0; cur && cur !== document.body && up < 4; up++) {
        if (cur.className && String(cur.className).indexOf('lightcharts-container') >= 0) { holder = cur; break; }
        cur = cur.parentElement;
      }
      if (!holder) continue;                         // 排除背景 / 水印等非图表画布
      if (seen.indexOf(holder) >= 0) continue;
      seen.push(holder);
      out.push({
        section: sectionFor(holder, marks),
        canvas: canvas,
        tip: findTooltip(canvas),
        root: holder
      });
    }
    // 标题定位不完整时的兜底：按图表出现顺序逐个补（地域 → 年龄 → 兴趣）。
    var fallback = ['地域分布', '年龄分布', '用户内容浏览分布'];
    var used = {};
    for (var u = 0; u < out.length; u++) if (out[u].section) used[out[u].section] = 1;
    for (var k = 0; k < out.length && k < fallback.length; k++) {
      if (out[k].section || used[fallback[k]]) continue;
      out[k].section = fallback[k];
      used[fallback[k]] = 1;
    }
    return out;
  }

  // tooltip 层：新版仍然是 .lightcharts-tooltip，但可能被包在多层 layer 里，
  // 因此向上找 4 层，再退化为「class 里带 tooltip 的元素」。
  function findTooltip(canvas) {
    var cur = canvas, depth = 0;
    while (cur && cur !== document.body && depth < 5) {
      var t = cur.querySelector ? cur.querySelector('.lightcharts-tooltip') : null;
      if (t) return t;
      cur = cur.parentElement;
      depth++;
    }
    cur = canvas;
    for (var up = 0; cur && cur !== document.body && up < 5; up++) {
      var all = cur.querySelectorAll ? cur.querySelectorAll('[class*="tooltip"], [class*="Tooltip"]') : [];
      for (var i = 0; i < all.length; i++) {
        if (all[i].querySelector && all[i].querySelector('canvas')) continue;
        return all[i];
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function findChartIn(charts, section) {
    for (var i = 0; i < charts.length; i++) if (charts[i].section === section) return charts[i];
    return null;
  }

  // ---------- tooltip 文本解析 ----------
  // 新版卡片：[占比][14.26%][TGI][125.72][广东省(排名 1)]
  // 旧版文本：时尚\n占比\n14.26%\nTGI\n125.72
  // 兴趣卡片：14.26%\n时尚\n点击查看兴趣详情（没有「占比」字样）
  function pickTipName(lines, flat) {
    for (var i = lines.length - 1; i >= 0; i--) {
      var ln = lines[i];
      if (/占比|TGI|点击查看|返回上一级|^关键词$/i.test(ln)) continue;
      if (/^-?[\d,.\s%]+$/.test(ln)) continue;
      var s = cleanName(ln);
      if (s) return s;
    }
    // 名称在数值前（手机品牌 / 年龄等旧卡片）
    var pre = flat.split(/占比/)[0];
    pre = cleanName(pre);
    if (pre && !/^-?[\d,.]+\s*%?$/.test(pre) && !/TGI/i.test(pre)) return pre;
    return '';
  }

  function normPct(numStr) {
    var s = String(numStr == null ? '' : numStr).replace(/,/g, '');
    if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s ? s + '%' : '';
  }

  function parseTipRows(raw) {
    if (!raw) return [];
    var text = String(raw).replace(/\u00a0/g, ' ')
      .replace(/点击查看兴趣详情/g, '')
      .replace(/返回上一级/g, '');
    var lines = text.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    var flat = lines.join(' ').trim();
    if (!flat) return [];

    var name = pickTipName(lines, flat);
    var ratio = '';
    var m = flat.match(/占比\s*(-?[\d,]+(?:\.\d+)?)\s*%/);
    if (m) ratio = normPct(m[1]);
    else {
      m = flat.match(/(-?[\d,]+(?:\.\d+)?)\s*%/);      // 兴趣卡片没有「占比」标签
      if (m) ratio = normPct(m[1]);
    }
    var tgi = '';
    var tm = flat.match(/TGI\s*(-?[\d,]+(?:\.\d+)?|--)/i);
    if (tm) tgi = tm[1] === '--' ? '' : tm[1].replace(/,/g, '');

    if (!name || (!ratio && !tgi)) return [];
    return [{ name: name, ratio: ratio, tgi: tgi }];
  }

  function tipText(tip) {
    if (!tip) return '';
    try {
      var st = getComputedStyle(tip);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return '';
      return (tip.innerText || '').trim();
    } catch (e) { return ''; }
  }

  function addRow(pts, seen, row) {
    if (!row || !row.name) return;
    var key = row.name;
    if (seen[key]) return;
    seen[key] = 1;
    pts.push(row);
  }

  function hoverAt(canvas, x, y) {
    try {
      canvas.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true }));
      canvas.dispatchEvent(new MouseEvent('mouseover', { clientX: x, clientY: y, bubbles: true }));
      if (window.PointerEvent) {
        canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y, bubbles: true }));
      }
    } catch (e) { /* 合成事件失败则跳过该点 */ }
  }

  async function scanCanvas(chart) {
    var pts = [], seen = Object.create(null);
    if (!chart || !chart.canvas || !chart.tip) return pts;
    var canvas = chart.canvas, tip = chart.tip;
    var r;
    try { r = canvas.getBoundingClientRect(); } catch (e) { return pts; }
    if (!r || r.width < 2 || r.height < 2) return pts;
    var ys = [0.12, 0.3, 0.5, 0.72];
    var lastText = '';
    for (var yi = 0; yi < ys.length; yi++) {
      var y = r.top + r.height * ys[yi];
      for (var i = 1; i <= 56; i++) {
        var x = r.left + r.width * (i / 57);
        hoverAt(canvas, x, y);
        await sleep(15);
        var txt = tipText(tip);
        // tooltip 未变化说明这一点没命中新柱子（或仍是上一次残留），不必重复解析
        if (txt && txt !== lastText) {
          lastText = txt;
          var rows = parseTipRows(txt);
          for (var q = 0; q < rows.length; q++) addRow(pts, seen, rows[q]);
        }
      }
    }
    return pts;
  }

  // 图表首帧未画完 / tooltip 还没挂载时扫不到点，稍等再扫一次。
  async function scanWithRetry(chart) {
    var pts = await scanCanvas(chart);
    if (!pts.length) {
      await sleep(900);
      pts = await scanCanvas(chart);
    }
    return pts;
  }

  // 单行（yFrac）扫 x：tooltip 按 x 邻近命中，一行即可覆盖全部柱子。
  // 同名以「最后一次出现」的 xf 为准：最左侧 y 轴空白区会读到残留 tooltip。
  async function sweepBars(chart, steps, yFrac) {
    var order = [], idx = Object.create(null);
    if (chartStale(chart)) return order;
    var canvas = chart.canvas, tip = chart.tip;
    var r = rectOf(canvas);
    if (!r || r.width < 2 || r.height < 2) return order;
    var y = r.top + r.height * yFrac;
    for (var i = 1; i <= steps; i++) {
      var xf = i / (steps + 1);
      hoverAt(canvas, r.left + r.width * xf, y);
      await sleep(12);
      var rows = parseTipRows(tipText(tip));
      for (var q = 0; q < rows.length; q++) {
        var it = rows[q];
        if (!it.name) continue;
        if (idx[it.name] === undefined) {
          idx[it.name] = order.length;
          it.xf = xf;
          order.push(it);
        } else {
          var prev = order[idx[it.name]];
          prev.xf = xf;
          prev.ratio = it.ratio;
          prev.tgi = it.tgi;
        }
      }
    }
    return order;
  }

  // ---------- 区块容器 / 可见性 ----------

  function rectOf(el) { try { return el.getBoundingClientRect(); } catch (e) { return null; } }

  function isVisible(el) {
    try {
      var st = getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
    } catch (e) { /* 取不到样式时按可见处理 */ }
    var r = rectOf(el);
    return !r || r.width > 0 || r.height > 0;
  }

  function sectionRoot(title) {
    var label = findTitleEl([title]);
    if (!label) return null;
    var cur = label, depth = 0;
    while (cur && cur !== document.body && depth < 8) {
      if (cur.querySelector && cur.querySelector('canvas')) return cur;
      cur = cur.parentElement;
      depth++;
    }
    return label.parentElement || label;
  }

  // 地域卡片公共祖先：包含「城市级别 / 省份」字样且有画布的最小容器。
  // 若卡片是平铺的（没有公共容器），返回包含这些标题的最大容器，后续再按画布所在卡片归类。
  function regionRoot() {
    var label = findTitleEl(['城市级别']) || findTitleEl(['省份']);
    if (!label) {
      var charts = getCharts();
      for (var i = 0; i < charts.length; i++) if (charts[i].section === '地域分布') return charts[i].root;
      return null;
    }
    var cur = label, depth = 0, fallback = null;
    while (cur && cur !== document.body && depth < 10) {
      var txt = flatText(cur.innerText);
      var hasRegion = txt.indexOf('省份') >= 0 && (txt.indexOf('城市级别') >= 0 || txt.indexOf('城市') >= 0);
      if (cur.querySelector && cur.querySelector('canvas') && hasRegion) {
        var hasOthers = txt.indexOf('年龄分布') >= 0 || txt.indexOf('性别分布') >= 0
          || txt.indexOf('用户内容浏览分布') >= 0;
        if (!hasOthers) return cur;
        if (!fallback) fallback = cur;
      }
      cur = cur.parentElement;
      depth++;
    }
    return fallback || label.parentElement || label;
  }

  // 页面上实际存在几个地域维度标题（新版是省份 / 城市级别 / 城市三张卡片）。
  function countRegionTitles() {
    var n = 0;
    for (var i = 0; i < REGION_TITLES.length; i++) {
      if (findTitleEl([REGION_TITLES[i]])) n++;
    }
    return n;
  }

  // 画布归属哪个区块：向上找「最近的、且只含一个区块标题」的卡片。
  // 直接看 innerText 会被卡片里的说明文字（如「点击地图可查看各省份下城市排名」）干扰，
  // 因此只认长度很短、与标题完全相等的文本节点。
  function nearestSectionTitle(canvas) {
    var all = TITLES.concat(REGION_TITLES);
    var cur = canvas, depth = 0;
    while (cur && cur !== document.body && depth < 7) {
      var found = [];
      var walker = document.createTreeWalker(cur, NodeFilter.SHOW_TEXT, null);
      var node;
      while ((node = walker.nextNode())) {
        var s = flatText(node.nodeValue);
        if (!s || s.length > 8) continue;
        if (all.indexOf(s) >= 0 && found.indexOf(s) < 0) found.push(s);
      }
      if (found.length === 1) return found[0];
      if (found.length > 1) return '';              // 已越过卡片边界
      cur = cur.parentElement;
      depth++;
    }
    return '';
  }

  function browsingChart(title) {
    var root = sectionRoot(title);
    var c = root && root.querySelector('.lightcharts-container');
    if (!c) return null;
    var holder = c.parentElement;
    var canvas = c.querySelector('canvas');
    var tip = findTooltip(canvas) || (holder ? holder.querySelector('.lightcharts-tooltip') : null);
    if (!canvas || !tip) return null;
    return { section: title, canvas: canvas, tip: tip, root: root };
  }

  function chartStale(ch) {
    return !ch || !ch.canvas || !ch.canvas.isConnected || !ch.tip;
  }

  // 扫描区块「当前视图」的图表；每次都重新查询，避免持有切换页签后已失效的引用。
  async function scanSection(title) {
    var chart = findChartIn(getCharts(), title);
    if (!chart) {
      var root = sectionRoot(title);
      var c = root && root.querySelector('.lightcharts-container');
      if (c) {
        chart = {
          section: title,
          canvas: c.querySelector('canvas'),
          tip: findTooltip(c.querySelector('canvas')),
          root: c
        };
      }
    }
    return chart ? await scanCanvas(chart) : [];
  }

  // ---------- 地域（表格 → 地图扫描） ----------

  async function clickTab(label) {
    var cands = document.querySelectorAll('button, [role="tab"], [class*="tabItem"], [class*="tab-"]');
    var target = null;
    for (var i = 0; i < cands.length; i++) {
      var txt = String(cands[i].textContent || '').replace(/\s+/g, '');
      if (txt !== label) continue;                   // 精确匹配，避免「城市」误命中「城市级别」
      if (!isVisible(cands[i])) continue;
      target = cands[i];
      break;
    }
    if (!target) return false;
    try { target.click(); } catch (e) { return false; }
    await sleep(1400);
    return true;
  }

  // 扫地域卡片里所有可见地图画布，按画布所在卡片标题归到对应维度（省份 / 城市级别 / 城市）。
  async function sweepRegion() {
    var root = regionRoot();
    var out = {};
    var canvases = root ? root.querySelectorAll('canvas') : [];
    var seenNames = Object.create(null);
    for (var i = 0; i < canvases.length; i++) {
      var canvas = canvases[i];
      var holder = null, cur = canvas;
      for (var up = 0; cur && cur !== document.body && up < 4; up++) {
        if (cur.className && String(cur.className).indexOf('lightcharts-container') >= 0) { holder = cur; break; }
        cur = cur.parentElement;
      }
      if (!holder || !isVisible(holder)) continue;
      var label = nearestSectionTitle(canvas);
      if (REGION_TITLES.indexOf(label) < 0) continue;   // 不是地域卡片里的画布，跳过（避免把年龄/兴趣图表混进来）
      var pts = await scanCanvas({ canvas: canvas, tip: findTooltip(canvas), root: holder });
      for (var p = 0; p < pts.length; p++) {
        var row = pts[p];
        if (!row.name || seenNames[row.name]) continue;
        seenNames[row.name] = 1;
        if (!out[label]) out[label] = [];
        out[label].push(row);
      }
    }
    return out;
  }

  async function extractRegion() {
    var result = {}, got = 0, lastTab = REGION_TABS[0];
    for (var t = 0; t < REGION_TABS.length; t++) {
      var tab = REGION_TABS[t];
      var switched = await clickTab(tab);
      if (!switched && t > 0) continue;              // 页签切不过去就跳过该维度，避免同一份数据重复写入
      if (switched) lastTab = tab;
      await sleep(got ? 900 : 1200);
      var rows = parseRegionTable((document.body.innerText || '').split('\n'));
      if (!rows.length) {
        var byDim = await sweepRegion();
        rows = byDim[tab] || [];
        // 地图按类目名归类，维度名可能和当前页签不一致；非当前页签的成果先合并进来
        for (var key in byDim) {
          if (key !== tab && byDim[key] && byDim[key].length && !result[key]) {
            result[key] = byDim[key];
            got++;
          }
        }
      }
      if (rows.length) { result[tab] = rows; got++; }
    }
    if (!got) {
      // 全部页签都失败时，把当前视图的表格数据归到「最后成功切换过去的维度」。
      var rows2 = parseRegionTable((document.body.innerText || '').split('\n'));
      if (rows2.length) result[lastTab] = rows2;
    }
    return result;
  }

  // ---------- 用户内容浏览分布 ----------
  // 新版：父类数据里直接带 child_list（React 层已能取到）。
  // 兜底层：主标签柱状图仍然是极化柱图，扫一行即可拿到全部主标签；
  // 旧版的「点柱子下钻 + 返回上一级」在改版后已不存在，这里不再强行下钻。
  async function extractBrowsing() {
    var title = '用户内容浏览分布';
    var chart = browsingChart(title);
    if (chartStale(chart)) {
      lastBrowsingTabs = '未找到图表容器，退回单层扫描';
      return await scanSection(title);
    }
    var mains = await sweepBars(chart, 60, 0.3);
    if (!mains.length) {
      await sleep(900);
      mains = await sweepBars(chart, 60, 0.3);
    }
    lastBrowsingTabs = '主标签 ' + mains.length + ' 个（子类由数据层提供）';
    if (!mains.length) {
      var fb = await scanSection(title);
      if (fb.length) { lastBrowsingTabs = '主标签扫描为空，退回常规扫描'; return fb; }
    }
    return mains;
  }

  // ---------- 通用区块（手机品牌 / 手机价格） ----------
  function hasTitle(marks, name) {
    for (var i = 0; i < marks.length; i++) if (marks[i].t === name) return true;
    return false;
  }

  function parseTableNear(title) {
    var label = findTitleEl([title]);
    if (!label) return [];
    var root = label, depth = 0;
    while (root && root !== document.body && depth < 8) {
      if (root.querySelector('.lightcharts-container canvas')) break;
      root = root.parentElement;
      depth++;
    }
    var cur = root; depth = 0;
    while (cur && cur !== document.body && depth < 4) {
      var txt = cur.innerText || '';
      if (txt.indexOf('排名') >= 0 && txt.indexOf('TGI') >= 0) {
        var rows = parseRegionTable(txt.split('\n'));
        if (rows.length) return rows;
      }
      cur = cur.parentElement;
      depth++;
    }
    return [];
  }

  async function extractGeneric(charts, marks, title) {
    var chart = findChartIn(charts, title);
    if (chart) {
      var pts = await scanWithRetry(chart);
      if (pts.length) return pts;
    }
    if (!hasTitle(marks, title)) return [];
    return parseTableNear(title);
  }

  // ---------- 诊断辅助 ----------
  function dumpNearTitle(title) {
    var label = findTitleEl([title]);
    if (!label) return { found: false };
    var boxes = [];
    var cur = label;
    for (var up = 0; cur && cur !== document.body && up < 4; up++) {
      var all = cur.querySelectorAll('*');
      var lines = [];
      for (var i = 0; i < all.length; i++) {
        var t = (all[i].innerText || '').trim();
        if (t && t.length < 400) {
          var isLeaf = !all[i].querySelector('*');
          lines.push((isLeaf ? '[L] ' : '[C] ') + t.replace(/\s+/g, ' ').slice(0, 200));
        }
      }
      boxes.push({ up: up, tag: cur.tagName, cls: String(cur.className).slice(0, 80), sample: lines.slice(0, 15) });
      cur = cur.parentElement;
    }
    var best = boxes[0]; var bestLen = 0;
    for (var u = 0; u < boxes.length; u++) {
      var len = boxes[u].sample.join('\n').length;
      if (len > bestLen) { bestLen = len; best = boxes[u]; }
    }
    return {
      found: true,
      labelTag: label.tagName,
      labelCls: String(label.className).slice(0, 80),
      fullText: (label.innerText || '').slice(0, 800),
      bestContainer: best
    };
  }

  async function probeCanvasTip(chartName) {
    var chart = findChartIn(getCharts(), chartName);
    if (!chart) return { found: false, reason: 'no chart in getCharts()' };
    if (!chart.canvas) return { found: false, reason: 'no canvas' };
    if (!chart.tip) return { found: false, reason: 'no tooltip element' };
    var r;
    try { r = chart.canvas.getBoundingClientRect(); } catch (e) { r = null; }
    if (!r || r.width < 2) return { found: false, reason: 'canvas too small' };
    var y = r.top + r.height * 0.3;
    var samples = []; var seen = Object.create(null);
    for (var i = 1; i <= 30; i++) {
      var xf = i / 31;
      hoverAt(chart.canvas, r.left + r.width * xf, y);
      await sleep(12);
      var txt = tipText(chart.tip);
      if (txt && !seen[txt]) { seen[txt] = 1; samples.push({ xf: xf.toFixed(2), text: txt.slice(0, 120) }); }
    }
    return { found: true, rect: { w: Math.round(r.width), h: Math.round(r.height) }, samples: samples.slice(0, 10) };
  }

  // ---------- 页型识别与页名 ----------

  // 按 URL 识别页型：keyword / topic / daren / video / unknown。
  function detectPage() {
    try {
      var u = new URL(location.href);
      var p = u.pathname || '';
      if (p.indexOf('/daren/detail') >= 0) return 'daren';
      if (p.indexOf('/videoanalysis') >= 0) return 'video';
      if (p.indexOf('/analysis') >= 0) return u.searchParams.get('topic') ? 'topic' : 'keyword';
    } catch (e) { /* 忽略 */ }
    return 'unknown';
  }

  function pageLabel(page) {
    return { keyword: '关键词', topic: '话题', daren: '达人', video: '视频' }[page] || '未知页型';
  }

  // 页名解析（状态栏 / 排名页标题 / 导出文件名 / 关键词列的唯一来源）：
  //   关键词页 / 话题页：页头筛选行上的主题 chip —— .filterDate-* 内的 .tag-*（取不到回退 URL 参数）
  //   达人页          ：作者资料卡里的昵称节点    —— .author-* 卡片内的 .nickname-*
  //   视频页          ：视频详情卡的标题          —— .videoAnalysis-* → .tabHead-* → span.title-*
  // 这些类名是 CSS Modules 生成（语义前缀 + 构建哈希），按前缀匹配，哈希变化不影响定位。
  function pageName(page) {
    var u;
    try { u = new URL(location.href); } catch (e) { return ''; }
    try {
      if (page === 'keyword' || page === 'topic') {
        var want = page === 'keyword' ? (u.searchParams.get('keyword') || '') : '';
        var chips = document.querySelectorAll('[class*="filterDate-"] [class*="tag-"]');
        var pick = '';
        for (var ci = 0; ci < chips.length; ci++) {
          var tn = textOf(chips[ci]).replace(/[×✕⨯]/g, '').trim();
          if (!tn) continue;
          if (want && tn === want) { pick = tn; break; }
          if (!pick && !/^\d{4}[-/.]\d{1,2}|近\d+天|最近\d+天|^\d+天|今天|昨天|本周|本月/.test(tn)) pick = tn;
        }
        if (pick) return pick;
        if (page === 'keyword') {
          // URLSearchParams 已解码，不能再 decodeURIComponent（含 % 的关键词会抛错）
          return u.searchParams.get('keyword') || '';
        }
        return u.searchParams.get('topic') || '';
      }
      if (page === 'daren') {
        var nick = document.querySelector('[class*="author-"] [class*="nickname-"]');
        var dn = textOf(nick);
        if (dn) return dn;
        var uid = u.searchParams.get('uid');
        return uid ? '达人' + uid : '';
      }
      if (page === 'video') {
        var vt = textOf(document.querySelector(
          '[class*="videoAnalysis-"] [class*="tabHead-"] span[class*="title-"]'));
        if (vt) return vt;
        var id = u.searchParams.get('id');
        return id ? '视频' + id : '';
      }
    } catch (e) { /* 忽略 */ }
    return '';
  }

  // ---------- CSV ----------

  function csvEscape(s) {
    s = (s == null ? '' : String(s));
    // 制表符与回车也必须转义：Excel/Numbers 会把裸 CR 当成换行，导致整行错位。
    return /[",\r\n\t]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function buildCsv(sections) {
    // 父类列：二级类目的显式父标签（用户内容浏览分布下钻时已知），
    // 供排名页直接判定父子关系，不再靠「分类名里是否带下划线」反推。
    var lines = ['区块,分类,占比,TGI,父类'];
    var order = ['地域分布', '年龄分布', '性别分布', '用户内容浏览分布', '手机品牌分布', '手机价格分布'];
    // 固定顺序之外若还有区块（未来新增），追加在最后，避免静默丢数据。
    var keys = Object.keys(sections);
    for (var k = 0; k < keys.length; k++) if (order.indexOf(keys[k]) < 0) order.push(keys[k]);
    for (var i = 0; i < order.length; i++) {
      var name = order[i];
      var data = sections[name];
      if (!data) continue;
      if (Array.isArray(data)) {
        for (var j = 0; j < data.length; j++) {
          var it = data[j];
          lines.push([csvEscape(name), csvEscape(it.name), csvEscape(it.ratio), csvEscape(it.tgi), csvEscape(it.parent || '')].join(','));
        }
      } else {
        var tabs = Object.keys(data);
        for (var t = 0; t < tabs.length; t++) {
          var tab = tabs[t];
          for (var m = 0; m < data[tab].length; m++) {
            var r = data[tab][m];
            // 地域/手机等按页签拆分的区块，页签是维度而非父类，父类列留空。
            lines.push([csvEscape(name + '-' + tab), csvEscape(r.name), csvEscape(r.ratio), csvEscape(r.tgi), csvEscape(r.parent || '')].join(','));
          }
        }
      }
    }
    return lines.join('\r\n');
  }

  // 单个区块的行数：数组=平铺区块；对象=带页签的区块（值为各页签的行数组）。
  function rowCount(d) {
    if (!d) return 0;
    if (Array.isArray(d)) return d.length;
    var n = 0, tabs = Object.keys(d);
    for (var t = 0; t < tabs.length; t++) n += d[tabs[t]].length;
    return n;
  }

  function countRows(sections) {
    var n = 0;
    var keys = Object.keys(sections);
    for (var i = 0; i < keys.length; i++) n += rowCount(sections[keys[i]]);
    return n;
  }

  // 先整页滚动一遍，逼出懒加载/虚拟化渲染的图表，再回到顶部。
  async function scrollThrough() {
    try {
      var h = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);
      var step = Math.max(200, window.innerHeight * 0.8);
      for (var y = 0; y < h; y += step) { window.scrollTo(0, y); await sleep(180); }
      window.scrollTo(0, 0);
      await sleep(500);
    } catch (e) { /* 忽略 */ }
  }

  async function extractAll() {
    await scrollThrough();
    var page = detectPage();
    // 页名在切页签之前取：那时页面是原始结构，标题类元素一定在位。
    var name = pageName(page);
    pageNameHint = name;
    var sections = {
      '地域分布': null, '年龄分布': [], '性别分布': [],
      '用户内容浏览分布': [], '手机品牌分布': [], '手机价格分布': []
    };
    var debug = {
      pageType: page,
      fiber: false,
      dims: [],
      sources: {},
      genderText: '',
      browsingTabs: ''
    };

    // ① React 数据层（新版首选）
    var rx = null;
    try {
      rx = reactExtract();
      // 数据接口可能晚于首帧返回：Fiber 在但一个维度都没读到，稍等重试一次。
      if (rx && rx.fiber && (!rx.found || !Object.keys(rx.found).length)) {
        await sleep(1200);
        rx = reactExtract();
      }
      debug.fiber = !!(rx && rx.fiber);
      if (rx && rx.found) debug.dims = Object.keys(rx.found);
      applyReact(sections, rx);
    } catch (e) {
      debug.reactError = String((e && e.message) || e);
    }

    // ② canvas 图表兜底（React 层没取到的区块才扫，避免无谓耗时）
    var marks = findTitleMarks();
    var charts = getCharts(marks);
    debug.charts = charts.map(function (c) {
      var r = null;
      try { r = c.canvas.getBoundingClientRect(); } catch (e) { r = null; }
      return {
        section: c.section || '未知',
        top: r ? Math.round(r.top) : -1,
        w: r ? Math.round(r.width) : -1,
        hasTip: !!c.tip
      };
    });
    if (!sections['年龄分布'] || !sections['年龄分布'].length) {
      var ageChart = findChartIn(charts, '年龄分布');
      if (ageChart) sections['年龄分布'] = await scanWithRetry(ageChart);
      if (sections['年龄分布'].length) debug.sources['年龄分布'] = 'canvas';
    }
    if (!sections['手机品牌分布'] || !sections['手机品牌分布'].length) {
      sections['手机品牌分布'] = await extractGeneric(charts, marks, '手机品牌分布');
      if (sections['手机品牌分布'].length) debug.sources['手机品牌分布'] = 'canvas';
    }
    if (!sections['手机价格分布'] || !sections['手机价格分布'].length) {
      sections['手机价格分布'] = await extractGeneric(charts, marks, '手机价格分布');
      if (sections['手机价格分布'].length) debug.sources['手机价格分布'] = 'canvas';
    }
    if (!sections['用户内容浏览分布'] || !sections['用户内容浏览分布'].length) {
      if (page !== 'daren'
          && (hasTitle(marks, '用户内容浏览分布') || findChartIn(charts, '用户内容浏览分布'))) {
        sections['用户内容浏览分布'] = await extractBrowsing();
        if (sections['用户内容浏览分布'].length) debug.sources['用户内容浏览分布'] = 'canvas';
      }
    }

    // ③ DOM 层兜底
    if (!sections['性别分布'] || !sections['性别分布'].length) {
      sections['性别分布'] = extractGender();
      if (sections['性别分布'].length) debug.sources['性别分布'] = 'dom';
    }
    // 地域：React 层可能只拿到部分维度（例如三张地图只识别出省份），
    // 按页面上实际存在的地域卡片数量判断是否补采；补采只填空缺维度，不覆盖已有数据。
    var expectedRegion = countRegionTitles();
    var haveRegion = sections['地域分布'] ? Object.keys(sections['地域分布']).length : 0;
    var regionMissing = !haveRegion || (expectedRegion >= 2 && haveRegion < expectedRegion);
    if (regionMissing) {
      var regionBak = await extractRegion();
      if (regionBak && Object.keys(regionBak).length) {
        if (!sections['地域分布']) sections['地域分布'] = {};
        for (var rk in regionBak) {
          if (regionBak[rk] && regionBak[rk].length && !sections['地域分布'][rk]) {
            sections['地域分布'][rk] = regionBak[rk];
          }
        }
      }
      if (rowCount(sections['地域分布'])) debug.sources['地域分布'] = 'dom/canvas';
    }
    if (!sections['地域分布']) sections['地域分布'] = {};

    // 标记 React 层来源（便于线上定位是数据层生效还是降级到了 canvas）
    if (rx && rx.fiber) {
      var maybe = ['年龄分布', '性别分布', '用户内容浏览分布', '手机品牌分布', '手机价格分布', '地域分布'];
      for (var mi = 0; mi < maybe.length; mi++) {
        if (!debug.sources[maybe[mi]] && rowCount(sections[maybe[mi]])) debug.sources[maybe[mi]] = 'react';
      }
    }

    debug.genderText = lastGenderBoxText;
    debug.browsingTabs = lastBrowsingTabs;
    debug.counts = {};
    var secKeys = Object.keys(sections);
    for (var sk = 0; sk < secKeys.length; sk++) debug.counts[secKeys[sk]] = rowCount(sections[secKeys[sk]]);

    var totalRows = countRows(sections);
    // 诊断 dump 代价较高，只有一行都没抓到、确实需要排查时才生成。
    if (totalRows === 0) {
      debug.dumps = {
        genderBlock: dumpNearTitle('性别分布'),
        phoneBrandBlock: dumpNearTitle('手机品牌分布'),
        phonePriceBlock: dumpNearTitle('手机价格分布')
      };
      debug.probes = {
        phoneBrandCanvas: await probeCanvasTip('手机品牌分布'),
        phonePriceCanvas: await probeCanvasTip('手机价格分布')
      };
    }

    bridge('onLog', '已解析 ' + Object.keys(sections).length + ' 个区块、' + totalRows
        + ' 行（' + pageLabel(page) + '页）');

    var csv = buildCsv(sections);
    return {
      ok: totalRows > 0,
      pageType: page,
      keyword: name,
      generatedAt: new Date().toISOString(),
      debug: debug,
      rowCount: totalRows,
      csv: csv
    };
  }

  window.__dyRun = async function () {
    if (window.__dyRunning) return;
    window.__dyRunning = true;
    bridge('onLog', '开始抓取…');
    try {
      var res = await extractAll();
      bridge('onResult', JSON.stringify(res));
    } catch (e) {
      bridge('onError', String((e && e.stack) || e));
    } finally {
      window.__dyRunning = false;
    }
  };

  // watcher：统一为手动触发，无论关键词 / 话题 / 达人 / 视频四种页面，
  // 都等待用户点底部「开始抓取」按钮才执行。脚本只负责探测页面是否已就绪。
  (function watch() {
    var ticks = 0;
    var lastUrl = '';
    var reported = false;
    setInterval(function () {
      try {
        if (location.href !== lastUrl) {
          lastUrl = location.href;
          reported = false;
          ticks = 0;
        }
        if (reported) return;
        ticks++;
        var ready = false;
        try {
          var txt = document.body ? document.body.innerText : '';
          var hasCanvas = document.querySelectorAll('canvas').length > 0;
          ready = hasCanvas && /地域分布|年龄分布|性别分布|用户内容浏览分布|手机品牌分布|手机价格分布/.test(txt);
        } catch (e) { ready = false; }
        var page = detectPage();
        if (ready) {
          reported = true;
          if (page !== 'unknown') {
            bridge('onLog', pageLabel(page) + '页已就绪，点底部「开始抓取」提取数据');
          } else {
            bridge('onLog', '页面已就绪，点底部「开始抓取」提取数据');
          }
        } else if (ticks > 300) {
          reported = true;
          bridge('onLog', '未检测到分析区块，请确认已进入对应分析页');
        }
      } catch (e) { /* 忽略探测异常，下一轮继续 */ }
    }, 1000);
  })();
})();
