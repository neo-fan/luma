/**
 * 选剧 → 详情弹框 → 播放的路由契约。
 *
 * 2026-12-11 需求：首页 / 搜索页点影片不跳整页详情路由，而是弹出详情框；
 * 弹框里点播放才跳播放路由。这样 URL 只有「原页 → 播放」一跳，不再经过
 * `/detail`，路由保持干净。收藏 / 历史 / 深链仍走整页详情。
 *
 * 这里用源码契约钉住两个关键点，防止以后有人把卡片入口改回 navigate("detail")。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(resolve(here, p), "utf8");

describe("home / search open a detail modal instead of a detail route", () => {
  it("HomePage opens the modal, not a detail route", () => {
    const home = read("../../src/pages/HomePage.tsx");
    const start = home.indexOf("const openVod");
    const open = home.slice(start, start + 700);
    expect(open).toContain("openDetailModal(");
    expect(home).not.toContain('name: "detail"');
  });

  it("SearchPage opens the modal, not a detail route", () => {
    const search = read("../../src/pages/SearchPage.tsx");
    const at = search.indexOf("putDetailSeed(hit.siteKey");
    expect(at).toBeGreaterThan(-1);
    const open = search.slice(at, at + 400);
    expect(open).toContain("openDetailModal(");
    // 整页上没有残留的 detail 路由跳转。
    expect(search).not.toContain('name: "detail"');
  });

  it("Favorites and History open the modal too, not a detail route", () => {
    for (const file of ["../../src/pages/FavoritesPage.tsx", "../../src/pages/HistoryPage.tsx"]) {
      const src = read(file);
      const at = src.indexOf("const openDetail = ");
      expect(at).toBeGreaterThan(-1);
      const open = src.slice(at, at + 600);
      expect(open).toContain("openDetailModal(");
    }
  });

  it("modal has no 返回 arrow, uses an explicit close button instead", () => {
    const modal = read("../../src/components/DetailModal.tsx");
    // 弹框是覆盖层：关闭是「原地消失」，不是「导航后退」——不能给返回箭头。
    expect(modal).toContain("hideBack");
    expect(modal).toContain('className="detail-modal__close"');
    expect(modal).toContain('aria-label="关闭"');
    // 点遮罩也要能关。
    expect(modal).toContain("onClick={close}");
    // 整页详情仍保留返回（DetailPage 默认 hideBack=false）。
    const page = read("../../src/pages/DetailPage.tsx");
    expect(page).toContain("hideBack = false");
    expect(page).toContain('name="back"');
  });

  it("modal layers follow the semantic z-index scale", () => {
    // 浮层按语义分 3 档（dialog < panel < command）。详情弹框在 dialog 档，
    // 换源面板（.overlay）在 panel 档——弹框里再开面板才不会被盖住。
    const base = read("../../src/styles/base.css");
    const z = (name: string) =>
      Number(base.match(new RegExp(`--${name}:\\s*(\\d+)`))?.[1] ?? "0");
    expect(z("z-dialog")).toBeGreaterThan(0);
    expect(z("z-dialog")).toBeLessThan(z("z-panel"));
    expect(z("z-panel")).toBeLessThan(z("z-command"));

    expect(read("../../src/styles/detail-modal.css")).toContain("var(--z-dialog)");
    expect(read("../../src/styles/player-panels.css")).toMatch(
      /\.overlay\s*\{[^}]*z-index:\s*var\(--z-panel\)/s,
    );
    expect(read("../../src/styles/command-palette.css")).toContain("var(--z-command)");
  });

  it("DetailModal closes before routing to play, and swaps source in place", () => {
    const modal = read("../../src/components/DetailModal.tsx");
    // 切换源（detail）原地换弹框内容，不关弹框跳整页。
    expect(modal).toContain('view.name === "detail"');
    expect(modal).toContain("openDetailModal(");
    // 其余导航先关弹框再路由。
    expect(modal).toContain("onClose();");
    expect(modal).toContain("navNavigate(view, replace)");
  });
});
