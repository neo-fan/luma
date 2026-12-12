import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** 源码契约：跨文件约定的「体验统一」规则，靠读源码字符串锁定，避免回归。 */
const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

describe("experience unity contract", () => {
  it("uses the three z-index tokens instead of hand-written numbers", () => {
    const base = read("../../src/styles/base.css");
    expect(base).toContain("--z-dialog:");
    expect(base).toContain("--z-panel:");
    expect(base).toContain("--z-command:");
    const modal = read("../../src/styles/detail-modal.css");
    expect(modal).toContain("var(--z-dialog)");
    const panels = read("../../src/styles/player-panels.css");
    expect(panels).toContain("var(--z-panel)");
    const palette = read("../../src/styles/command-palette.css");
    expect(palette).toContain("var(--z-command)");
    // 数值顺序：弹层 < 面板 < 命令面板，换源面板才能压住详情弹框。
    const z = (name: string) =>
      Number(base.match(new RegExp(`${name}:\\s*(\\d+)`))?.[1] ?? "0");
    expect(z("--z-dialog")).toBeLessThan(z("--z-panel"));
    expect(z("--z-panel")).toBeLessThan(z("--z-command"));
  });

  it("gives ConfirmDialog the same close button as other dialogs", () => {
    const confirm = read("../../src/components/ConfirmDialog.tsx");
    expect(confirm).toContain('className="confirm__close"');
    expect(confirm).toContain('label="关闭"');
    const css = read("../../src/styles/feedback.css");
    expect(css).toContain(".confirm__close");
  });

  it("sends action results to toast, not inline tip--ok", () => {
    const settings = read("../../src/pages/SettingsPage.tsx");
    expect(settings).toContain("notify.success(message)");
    expect(settings).toContain("onNotice={handleNotice}");
    expect(settings).not.toContain("tip--ok");
    const epg = read("../../src/components/settings/EpgsSection.tsx");
    expect(epg).toContain("notify.success(");
    expect(epg).not.toContain("tip--ok");
  });

  it("renders history as compact rows and keeps resume + douban fallback", () => {
    const page = read("../../src/pages/HistoryPage.tsx");
    expect(page).toContain("<HistoryRow");
    expect(page).toContain("doubanTitle={item.name}");
    expect(page).not.toContain("vod-grid");
    const row = read("../../src/components/HistoryRow.tsx");
    expect(row).toContain("fetchDoubanMeta(");
    expect(row).toContain('tip="none"');
    expect(row).toContain("onResume");
  });

  it("adds batch management to favorites", () => {
    const page = read("../../src/pages/FavoritesPage.tsx");
    expect(page).toContain("fav-select");
    expect(page).toContain("removeSelected");
    expect(page).toContain("<ConfirmDialog");
    expect(page).toContain("已选 {selected.size} 条");
  });

  it("keeps the settings section nav horizontal", () => {
    const page = read("../../src/pages/SettingsPage.tsx");
    expect(page).toContain('aria-label="设置分区"');
    const css = read("../../src/styles/pages.css");
    const layout = css.slice(
      css.indexOf(".settings-layout {"),
      css.indexOf(".settings-nav {"),
    );
    const nav = css.slice(
      css.indexOf(".settings-nav {"),
      css.indexOf(".settings-nav__item {"),
    );
    expect(layout).toContain("display: block");
    expect(nav).toContain("position: sticky");
    expect(nav).toContain("overflow-x: auto");
    expect(css).toContain("scroll-margin-top: 64px");
  });
});
