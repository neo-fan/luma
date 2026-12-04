/**
 * Luma 版 catvod 薄适配（FongMi class-based Spider 契约）。
 *
 * 只提供新版 class-based 源真正会用到的最小面：`Spider` 基类（无参构造、
 * init(extend)、原型方法绑定到实例）与 net/local/js/wasm/dialog 薄对象。
 * 不照搬上游 `net.js` / `dialog.js` 的 WebSocket / 文件 / 原生加解密桥——
 * 那些依赖 Android 运行时，QuickJS 宿主给不了，照搬只会整站中断。
 *
 * `host` 由 `catvod:host` 虚拟模块提供（见 qjs-runner 的 HOST_MODULE_JS），
 * 里面带 siteKey 与本地反代端口，由宿主在 install_host 时注入全局。
 */
import host from 'catvod:host';

// -- 薄 net/local/js/wasm/dialog：委托宿主已有全局 ------------------------
// `net.req` 是 class-based 源的第一入口（真实源 9anime.js 每条链路都走它），
// 上游 net.js 的 `req` 是 async 且失败时返回 { code:'', headers:{}, content:'',
// error }。宿主 globalThis.req 同形（{code, content, headers, error}），且带
// then/catch，`await` 与 `.catch` 都能用，直接委托即可。
var DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function _serial(items, worker) {
  var list = items || [], out = [], at = 0;
  function next() {
    if (at >= list.length) return Promise.resolve(out);
    var i = at++;
    return Promise.resolve(worker(list[i], i)).then(function (v) { out[i] = v; return next(); });
  }
  return next();
}

var net = {
  req: function (url, options) { return globalThis.req(url, options); },
  get: function (url, options) { return globalThis.req(url, options); },
  request: function (url, options) { return globalThis.req(url, options); },
  post: function (url, data, options) {
    var o = Object.assign({}, options || {}, { method: 'POST', body: data });
    return globalThis.req(url, o);
  },
  json: function (url, options) {
    return Promise.resolve(globalThis.req(url, options)).then(function (res) {
      if (res && res.error) throw new Error(String(res.error));
      if (res && (res.code < 200 || res.code >= 300)) throw new Error('HTTP ' + res.code);
      return JSON.parse(res.content);
    });
  },
  batch: function (requests, limit) {
    return _serial(requests, function (item) {
      var it = item || {};
      return net.req(it.url, it.options || {});
    });
  },
  map: function (items, mapper, limit) {
    return _serial(items, mapper);
  },
  sleep: function (ms) {
    return new Promise(function (resolve) {
      if (typeof globalThis.setTimeout === 'function') globalThis.setTimeout(resolve, ms || 0);
      else resolve();
    });
  },
  getUserAgent: function () { return DEFAULT_UA; },
  // 网络缓存依赖宿主持久层；这里退化为「执行 loader、不落盘」，保持可 await
  // 与返回值语义，不引入假缓存（假命中会让源拿到过期数据）。
  cached: function (key, options, loader) { return Promise.resolve().then(loader); },
  refresh: function (key, options, loader) {
    return Promise.resolve().then(loader).then(function () { return undefined; });
  },
  peek: function () { return null; },
  clearCache: function () {},
  download: function () { return Promise.resolve(); },
  getCookie: function () { return ''; },
  setCookie: function () {},
  // 流式/WebSocket 需要宿主长连接与字节通道，Luma 的请求级 QuickJS 宿主给不了。
  // 显式拒绝而不是静默返回空串——静默会让源把空流当成功、一直拉到 EOF 卡死。
  openStream: function () { return Promise.reject(new Error('net.openStream 暂不支持（Luma QuickJS 宿主无流式通道）')); },
  stream: function () { return Promise.reject(new Error('net.stream 暂不支持（Luma QuickJS 宿主无流式通道）')); },
  ws: function () { return Promise.reject(new Error('net.ws 暂不支持（Luma QuickJS 宿主无 WebSocket）')); },
  connect: function () { throw new Error('net.connect 暂不支持（Luma QuickJS 宿主无 socket）'); },
  session: function () { return net; }
};

// 上游 local 的 get(key, fallback) 在缺失时返回 fallback。宿主 __luma_local_*
// 只存字符串，这里补 JSON 往返与 fallback；解析失败按原始字符串返回（宿主与
// drpy2 共用同一存储，不能假定内容一定是本模块写的 JSON）。
var local = {
  get: function (key, fallback) {
    var raw = globalThis.local ? globalThis.local.get(String(key)) : undefined;
    if (raw === undefined || raw === null || raw === '') return fallback === undefined ? null : fallback;
    try { return JSON.parse(raw); } catch (e) { return raw; }
  },
  set: function (key, value) {
    var raw;
    try { raw = JSON.stringify(value); } catch (e) { raw = String(value); }
    if (raw === undefined) raw = '';
    if (globalThis.local) globalThis.local.set(String(key), raw);
  },
  'delete': function (key) {
    if (globalThis.local) globalThis.local['delete'](String(key));
  }
};
// 依赖 Node / Java 原生桥的加解密无法忠实复刻：给空兜底，保证规则降级出空结果
// 而不是 ReferenceError 整站中断（与 HOST_JS 的 ds STUBS 口径一致）。
var js = {
  md5X: function (s) { return globalThis.md5X(s); },
  aesX: function () { return ''; },
  desX: function () { return ''; },
  rsaX: function () { return ''; }
};
var wasm = {};
var dialog = { actions: function () { return []; } };

// -- 上游 net.js re-export 的常用 helper（薄实现）--------------------------
function proxyUrl(params) { return host.proxyUrl(params); }
function danmakuUrl() { return host.danmakuUrl(); }
function joinUrl(base, path) {
  if (!path) return base;
  if (/^https?:\/\//i.test(path)) return path;
  return String(base).replace(/\/$/, '') + '/' + String(path).replace(/^\//, '');
}
function md5X(s) { return globalThis.md5X(s); }
function link(name, target) { return { name: name, target: target }; }
/**
 * 与上游 net.js 的 `page(items, pg, limit, total)` 逐字段对齐：未给 total 时
 * 由 items 总长推算并**按页切片**，返回 `{list, page, pagecount, limit, total}`。
 * 早期薄实现返回 `pg` 且不切片，导致 `categoryContent` 里 `return this.page(...)`
 * 的源每页都返回全量列表、且宿主读不到 `page/pagecount`，翻页直接失效。
 */
function page(items, pg, limit, total) {
  var list = items || [];
  var n = Math.max(1, Number(pg) || 1);
  var size = Number(limit);
  if (!isFinite(size) || size < 1) size = 20;
  var all = total;
  if (all === undefined || all === null) {
    all = list.length;
    list = list.slice((n - 1) * size, n * size);
  }
  all = Number(all);
  if (!isFinite(all) || all < 0) all = list.length;
  return {
    list: list,
    page: n,
    pagecount: Math.max(1, Math.ceil(all / size)),
    limit: size,
    total: all
  };
}

/**
 * 把原型链上的方法绑到实例：class 方法不 bind 时，脚本内部 `this.home(...)`
 * 会丢 this。与上游 catvod.js 的 bindMethods 语义一致，只换成 ES5 写法以适配
 * QuickJS 的严格模块作用域。
 */
function bindMethods(spider) {
  var names = new Set(['constructor']);
  var own = Object.getOwnPropertyNames(spider);
  for (var j = 0; j < own.length; j++) names.add(own[j]);
  var proto = Object.getPrototypeOf(spider);
  while (proto && proto !== Object.prototype) {
    var list = Object.getOwnPropertyNames(proto);
    for (var i = 0; i < list.length; i++) {
      var name = list[i];
      if (names.has(name)) continue;
      names.add(name);
      var d = Object.getOwnPropertyDescriptor(proto, name);
      if (d && typeof d.value === 'function') {
        Object.defineProperty(spider, name, {
          value: d.value.bind(spider), writable: true, configurable: true, enumerable: true
        });
      }
    }
    proto = Object.getPrototypeOf(proto);
  }
}

/** FongMi class-based Spider 基类：方法名与签名逐条对齐上游 catvod.js。 */
export class Spider {
  constructor() {
    this.siteKey = host.siteKey;
    this.net = net;
    this.local = local;
    this.js = js;
    this.wasm = wasm;
    this.dialog = dialog;
    bindMethods(this);
  }
  init(extend) {}
  homeContent(filter) { return { class: [] }; }
  homeVideoContent() { return { list: [] }; }
  categoryContent(tid, pg, filter, extend) { return { list: [] }; }
  detailContent(ids) { return { list: [] }; }
  searchContent(key, quick, pg) { return { list: [] }; }
  playerContent(flag, id, vipFlags) { return {}; }
  liveContent(url) { return ''; }
  manualVideoCheck() { return false; }
  isVideoFormat(url) { return false; }
  proxy(params) { return [404, 'text/plain', '']; }
  action(action) { return {}; }
  danmaku(id, emit) { throw new Error('Spider does not support live danmaku'); }
  destroy() {}
  proxyUrl(params) { return proxyUrl(params); }
  danmakuUrl(id) { return danmakuUrl(id); }
  link(name, target) { return link(name, target); }
  page(items, pg, limit, total) { return page(items, pg, limit, total); }
  log(message) { console.log(message); }
}

// Marker let the runner recognise a genuine class-based Spider without guessing
// from method names (which would mis-fire on drpy2's function exports). Any
// `export default class X extends Spider` inherits it through the prototype chain.
Spider.prototype.__luma_catvod_spider = true;

export { net, local, js, dialog, wasm };
export { proxyUrl, danmakuUrl, joinUrl, md5X, link, page };
