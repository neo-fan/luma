/**
 * `catvod:host` 虚拟模块的实体（FongMi class-based Spider 契约）。
 *
 * 上游 catvod.js 顶部 `import host from 'catvod:host'`，宿主需要提供 siteKey、
 * proxyUrl、danmakuUrl。这里的值都来自 qjs-runner 的 install_host 注入的全局：
 * siteKey 用 __luma_site，反代端口用 __luma_proxy_port（通道固定端口）。
 *
 * 纯静态 JS 资源，不依赖任何请求级替换——请求差异全在 globalThis 上，
 * 所以走 QuickJS 的 asset: loader 从磁盘读，不写成 JS-in-Rust。
 */
var port = globalThis.__luma_proxy_port || 0;
var siteKey = globalThis.__luma_site || 'default';

var host = {
  siteKey: siteKey,
  proxyUrl: function (params) {
    var base = 'http://127.0.0.1:' + port + '/proxy?do=js';
    if (!params) return base;
    if (typeof params === 'string') return base + '&' + params;
    var parts = [];
    for (var k in params) parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(params[k])));
    return parts.length ? base + '&' + parts.join('&') : base;
  },
  danmakuUrl: function () { return ''; },
  attach: function () { return true; }
};

export default host;
