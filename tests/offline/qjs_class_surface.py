"""FongMi class-based Spider 的「真实源形态」离线回归。

背景：原有的 `qjs_engine_check.py` 用合成源只验证了 `catvod` 虚拟模块、无参构造
与 `init(ext)`，因此漏掉了真实源（aar0u/CatVodSpiderJS 的 `js/9anime.js`，FongMi
新版 API 的实际写法）依赖的整条链路：

  * `import {Spider} from "catvod"`
  * `import {load} from "assets://js/vendor/cheerio.min.js"`（命名导入）
  * `import "assets://js/vendor/crypto-js.js"`（副作用导入，读 globalThis.CryptoJS）
  * `this.net.req(url, {headers, timeout})` → `{code, content, headers, error}`
  * `new URL(url).origin`、`String.prototype.matchAll`
  * `this.page(items, pg, limit)` → `{list, page, pagecount, limit, total}`
  * `detailContent(ids)` 收到的是**数组**

任何一条缺失，真实源都会在第一个请求或第一次翻页时崩掉，而合成源测不出来。
本检查起一个 loopback 桩服务把这些面一次跑通；不访问外网、不依赖桌面窗口。

运行： `<python-embed>/python.exe tests/offline/qjs_class_surface.py`
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SIDECAR = ROOT / "sidecars" / "qjs-runner"

PASS = 0
FAIL = 0


def check(ok: bool, name: str, detail: str = "") -> None:
    global PASS, FAIL
    if ok:
        PASS += 1
        print(f"PASS  [class-surface] {name}")
    else:
        FAIL += 1
        print(f"FAIL  [class-surface] {name}  {detail}")


def binary_path() -> Path | None:
    override = os.environ.get("LUMA_QJS_RUNNER")
    if override and Path(override).is_file():
        return Path(override)
    for prof in ("release", "debug"):
        for name in ("qjs-runner.exe", "qjs-runner"):
            cand = SIDECAR / "target" / prof / name
            if cand.is_file():
                return cand
    return None


HOME_HTML = """<html><body>
<div class="flw-item"><div class="film-detail"><h3 class="film-name">
  <a href="/anime/one/" title="One Piece">One Piece</a></h3></div></div>
<div class="flw-item"><div class="film-detail"><h3 class="film-name">
  <a href="/anime/two/" title="Two">Two</a></h3></div></div>
<a href="?page=2">2</a><a href="?page=5">5</a>
</body></html>"""

DETAIL_HTML = "<html><body><script>var animeSlug = 'one'; var totalEpisodes = 3;</script></body></html>"
GETSOURCES = json.dumps({"sources": {"file": "https://cdn.example/master.m3u8"}})


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # 静音
        pass

    def do_GET(self):
        if self.path.startswith("/home"):
            body, ctype = HOME_HTML.encode(), "text/html; charset=utf-8"
        elif self.path.startswith("/anime/one/"):
            body, ctype = DETAIL_HTML.encode(), "text/html; charset=utf-8"
        elif self.path.startswith("/stream/getSources"):
            body, ctype = GETSOURCES.encode(), "application/json"
        else:
            self.send_response(404)
            self.end_headers()
            self.wfile.write(b"not found")
            return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


PROBE = r"""
import {Spider} from "catvod";
import {load} from "assets://js/vendor/cheerio.min.js";
import "assets://js/vendor/crypto-js.js";
const CryptoJS = globalThis.CryptoJS;
const DOMAIN = "__BASE__";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";

export default class NineAnimeLike extends Spider {
  async html(url, headers = {}) {
    const res = await this.net.req(url, {headers: {"User-Agent": UA, ...headers}, timeout: 15000});
    if (res.error || res.code >= 400) throw new Error(`${url}: ${res.error || "HTTP " + res.code}`);
    return res.content;
  }
  async homeContent(filter) {
    const $ = load(await this.html(DOMAIN + "/home"));
    const seen = new Set();
    const list = [];
    $(".flw-item a").each((_, el) => {
      const $el = $(el);
      const id = $el.attr("href");
      if (!id || seen.has(id)) return;
      seen.add(id);
      list.push({vod_id: id, vod_name: $el.attr("title") || $el.text().trim()});
    });
    return {
      class: [{type_id: "/home", type_name: "首页"}],
      list,
      diag: {
        hasURL: typeof URL,
        hasMatchAll: typeof String.prototype.matchAll,
        cheerioLoad: typeof load,
        cryptoMd5: (CryptoJS && CryptoJS.MD5) ? CryptoJS.MD5("luma").toString() : null,
        netReq: typeof this.net.req,
        netJson: typeof this.net.json,
        hasPage: typeof this.page,
        siteKey: this.siteKey
      }
    };
  }
  async categoryContent(tid, pg, filter, extend) {
    const genre = extend?.genre;
    const page = Math.max(1, Number(pg) || 1);
    const html = await this.html(`${DOMAIN}/home?page=${page}&genre=${encodeURIComponent(genre || "")}`);
    const last = Math.max(page, ...[...html.matchAll(/\?page=(\d+)/g)].map((m) => Number(m[1])));
    const items = [{vod_id: "/anime/one/"}, {vod_id: "/anime/two/"}, {vod_id: "/anime/three/"}];
    return Object.assign({}, this.page(items, pg, 2), {genre: genre || "", last});
  }
  async searchContent(key, quick, pg = "1") {
    return {list: [{vod_id: "/anime/one/", vod_name: key}]};
  }
  async detailContent(ids) {
    // 上游契约：ids 是数组（9anime.js 直接读 ids[0]）。
    if (!Array.isArray(ids)) throw new Error("detailContent expects an array, got " + typeof ids);
    const html = await this.html(DOMAIN + ids[0]);
    const slug = (html.match(/var\s+animeSlug\s*=\s*['"]([^'"]+)['"]/) || [])[1];
    const episodes = slug ? [`1$/anime/${slug}/episode-1/`] : [];
    return {list: [{vod_id: ids[0], vod_name: "One", vod_play_from: "dub",
                    vod_play_url: episodes.join("#")}]};
  }
  async playerContent(flag, id) {
    const origin = new URL(DOMAIN).origin;
    const res = await this.net.req(`${origin}/stream/getSources?id=1`, {
      headers: {Referer: DOMAIN + "/"}, timeout: 15000
    });
    const data = JSON.parse(res.content);
    const file = data.enc ? data.enc : (data.sources && data.sources.file);
    return {parse: 0, url: file, header: {"User-Agent": UA, Referer: origin + "/"}, subs: []};
  }
}
"""


def frame(idx: int, base: str, method: str, args: list) -> dict:
    return {
        "id": idx,
        "source": PROBE.replace("__BASE__", base),
        "method": method,
        "args": args,
        "ext": "",
        "api": f"{base}/9anime.js",
        "site_key": "9anime",
        "proxy_port": 9978,
        "assets_dir": str(ROOT / "sidecars" / "qjs-assets"),
        "timeout_ms": 20000,
    }


def main() -> int:
    binary = binary_path()
    if not binary:
        check(False, "binary available", "set LUMA_QJS_RUNNER or build qjs-runner first")
        print("=" * 60)
        print(f"class surface check: {PASS} pass / {FAIL} fail")
        return 1
    print(f"using {binary}")

    srv = HTTPServer(("127.0.0.1", 0), Handler)
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    frames = [
        frame(1, base, "homeContent", [[]]),
        frame(2, base, "categoryContent", ["/home", 2, True, {"genre": "action"}]),
        frame(3, base, "searchContent", ["one", False, "1"]),
        frame(4, base, "detailContent", [["/anime/one/"]]),
        frame(5, base, "playerContent", ["dub", "/anime/one/episode-1/"]),
    ]
    payload = "".join(json.dumps(f, ensure_ascii=False) + "\n" for f in frames).encode()
    try:
        proc = subprocess.run([str(binary)], input=payload, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=180)
    finally:
        srv.shutdown()

    out = []
    for line in proc.stdout.decode("utf-8", "replace").splitlines():
        if line.strip():
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                out.append({"_parseerr": line[:200]})
    by_id = {r.get("id"): r for r in out if isinstance(r, dict)}

    home = by_id.get(1) or {}
    check(bool(home.get("ok")), "homeContent loads", str(home.get("error"))[:240])
    result = home.get("result") or {}
    diag = result.get("diag") or {}
    check(len(result.get("list") or []) == 2, "cheerio parses card list",
          str(result.get("list"))[:200])
    check(diag.get("cheerioLoad") == "function", "cheerio named import `load`", str(diag.get("cheerioLoad")))
    check(diag.get("cryptoMd5") == "7123372f52ef8a8be62f2cd3c7db812b",
          "crypto-js side-effect import reaches globalThis",
          str(diag.get("cryptoMd5")))
    check(diag.get("hasURL") == "function", "URL global", str(diag.get("hasURL")))
    check(diag.get("hasMatchAll") == "function", "String.matchAll", str(diag.get("hasMatchAll")))
    check(diag.get("netReq") == "function" and diag.get("netJson") == "function",
          "net.req / net.json exposed", f"{diag.get('netReq')}/{diag.get('netJson')}")
    check(diag.get("hasPage") == "function", "Spider.page helper", str(diag.get("hasPage")))
    check(diag.get("siteKey") == "9anime", "siteKey from host", str(diag.get("siteKey")))

    cat = by_id.get(2) or {}
    page = cat.get("result") or {}
    check(bool(cat.get("ok")), "categoryContent loads", str(cat.get("error"))[:240])
    check(page.get("genre") == "action", "extend reaches categoryContent", str(page.get("genre")))
    check(page.get("last") == 5, "matchAll scans page links", str(page.get("last")))
    check(page.get("page") == 2 and page.get("pagecount") == 2 and page.get("limit") == 2,
          "page() returns {page, pagecount, limit}", json.dumps(
              {k: page.get(k) for k in ("page", "pagecount", "limit", "total")}, ensure_ascii=False))
    # 3 条 / 第 2 页 / 每页 2 条 → 只剩 1 条，且 total=3（上游按页切片的语义）。
    check(len(page.get("list") or []) == 1 and page.get("total") == 3,
          "page() slices the list", json.dumps(
              {"n": len(page.get("list") or []), "total": page.get("total")}, ensure_ascii=False))

    det = by_id.get(4) or {}
    det_list = (det.get("result") or {}).get("list") or []
    check(bool(det.get("ok")), "detailContent loads", str(det.get("error"))[:240])
    check(bool(det_list) and det_list[0].get("vod_play_url", "").startswith("1$/anime/one/episode-1/"),
          "detailContent receives an id array", json.dumps(det_list[:1], ensure_ascii=False)[:240])

    play = by_id.get(5) or {}
    played = play.get("result") or {}
    check(bool(play.get("ok")), "playerContent loads", str(play.get("error"))[:240])
    check(played.get("url") == "https://cdn.example/master.m3u8",
          "playerContent resolves url", str(played.get("url")))
    check((played.get("header") or {}).get("Referer") == base + "/",
          "new URL().origin feeds Referer", json.dumps(played.get("header"), ensure_ascii=False))

    if len(out) != len(frames):
        check(False, "frame count", f"got {len(out)} of {len(frames)}")

    err = proc.stderr.decode("utf-8", "replace").strip()
    if err and FAIL:
        print("--- stderr ---")
        print(err[-1500:])

    print("=" * 60)
    print(f"class surface check: {PASS} pass / {FAIL} fail")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
