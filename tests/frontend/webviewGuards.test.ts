import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { blockAfter, requireAnchor } from "./readSource";

/**
 * WebView 收口契约：桌面应用不该带浏览器的默认行为。
 *
 * 这里不做真实事件派发（vitest 跑在 node 环境，没有 DOM），只钉住三件事：
 * 入口装了守卫、守卫挡住的是浏览器快捷键、Ctrl+R 仍然放行。
 */
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("webview guards", () => {
  it("installs the guards before React mounts", () => {
    const main = read("../../src/main.tsx");
    requireAnchor(main, "installWebviewGuards();", "guard install call");
    const installAt = main.indexOf("installWebviewGuards();");
    const mountAt = requireAnchor(main, "ReactDOM.createRoot", "React mount");
    expect(main).toContain('import { installWebviewGuards } from "./lib/webviewGuards";');
    expect(installAt).toBeLessThan(mountAt);
  });

  it("blocks the browser context menu and the usual browser keys", () => {
    const guards = read("../../src/lib/webviewGuards.ts");
    expect(guards).toContain('"contextmenu"');
    expect(guards).toContain('"dragover"');
    expect(guards).toContain('"drop"');
    expect(guards).toContain('case "F5"');
    expect(guards).toContain("event.preventDefault();");
    // Ctrl+F / Ctrl+P / Ctrl+S 这类「页内浏览器动作」在拦截名单里。
    const blocked = blockAfter(guards, "new Set([", "]);", "BLOCKED_CTRL_LETTERS");
    for (const key of ["f", "p", "s", "u"]) {
      expect(blocked).toContain(`"${key}"`);
    }
    // 缩放与开发者工具也要收，否则 Ctrl+滚轮还能把界面缩放成手机版。
    expect(guards).toContain("ZOOM_KEYS");
    expect(guards).toContain('lower === "i"');
  });

  it("keeps Ctrl+R as the only refresh entry", () => {
    const guards = read("../../src/lib/webviewGuards.ts");
    // 拦截名单里不能有 "r"：Ctrl+R 必须落到宿主默认刷新。
    const blocked = blockAfter(guards, "new Set([", "]);", "BLOCKED_CTRL_LETTERS");
    expect(blocked).not.toContain('"r"');
    expect(guards).toContain("Ctrl+R / Ctrl+Shift+R");
  });

  it("keeps selection off the chrome but on for body text", () => {
    const css = read("../../src/styles/base.css");
    expect(css).toContain("user-select: none;");
    expect(css).toContain(".detail-content,");
    expect(css).toContain("user-select: text;");
  });

  /**
   * 方向键在播放页是媒体键（ArtPlayer 的快进 / 音量），不该把「鼠标点过的
   * 按钮」升级成键盘焦点环：点侧栏「播放」进播放页后按 ←/→，那个图标会被
   * `:focus-visible` 的启发式点亮。修法只能在聚焦那一刻记「焦点是鼠标给的」，
   * 因为按键时 `:focus-visible` 已经翻成 true 了（实测），事后再问分不出来。
   */
  it("drops pointer-left focus on arrow keys", () => {
    const guards = read("../../src/lib/webviewGuards.ts");
    expect(guards).toContain('new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"])');
    // 只动指针给的焦点：键盘焦点（Tab / 程序化）必须保住
    expect(guards).toContain("pointerFocused.has(active)");
    expect(guards).toContain("pointerFocused.add(target)");
    expect(guards).toContain("pointerFocused.delete(active)");
    expect(guards).toContain("active.blur()");
    // 焦点归属要在指针按压期间记录，并在装机时挂上
    expect(guards).toContain("pointerPressed = true;");
    expect(guards).toContain('window.addEventListener("pointerdown", onPointerDown, true)');
    expect(guards).toContain('window.addEventListener("focusin", onFocusIn, true)');
    // 自己用方向键的控件与弹层焦点陷阱要豁免
    for (const marker of [
      "[aria-haspopup]",
      "[role='combobox']",
      "[role='tab']",
      "[role='dialog']",
      "[cmdk-root]",
    ]) {
      expect(guards).toContain(marker);
    }
    // 清理必须先于拦截判定：Alt+← 被拦时也要先清掉残留焦点
    const cleanAt = requireAnchor(guards, "dropStalePointerFocus(event);", "cleanup call");
    const blockAt = requireAnchor(guards, "if (!isBlocked(event))", "blocked check");
    expect(cleanAt).toBeLessThan(blockAt);
  });
});
