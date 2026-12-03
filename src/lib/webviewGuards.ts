/**
 * 把 WebView2 收回成「应用窗口」。
 *
 * 桌面应用不该有浏览器的默认脾气：右键菜单弹出「重新加载 / 检查」、F5 刷新、
 * Ctrl+F 找页面内容、把文件拖进窗口就跳走 —— 这些都会把用户从「用一个播放器」
 * 的语境里拽出去。这里统一在 window 上拦截，Ctrl+R 是唯一保留的刷新入口
 * （宿主默认行为，不拦）。
 *
 * 只挡浏览器级行为，不碰应用自己的快捷键：Ctrl+K 命令面板、Esc 关闭弹层、
 * 输入框里的 Ctrl+C/V/A 都由各自的组件处理。
 */

/** 有修饰键（Ctrl / Cmd）时要吞掉的字母键：打印、查看源码、保存、查找…… */
const BLOCKED_CTRL_LETTERS = new Set([
  "d", // 添加收藏（WebView2 无书签，但避免与未来快捷键冲突）
  "f", // 页内查找条
  "g", // 查找下一个
  "h", // 替换
  "j", // 下载
  "l", // 地址栏
  "n", // 新窗口
  "o", // 打开文件
  "p", // 打印
  "s", // 保存页面
  "t", // 新标签
  "u", // 查看源码
  "w", // 关窗口（窗口只有一个，交给标题栏按钮）
]);

/** 缩放：Ctrl +/-/0 与 Ctrl+滚轮。 */
const ZOOM_KEYS = new Set(["+", "-", "=", "0"]);

/** 方向键。桌面播放器里它们是媒体键（ArtPlayer 的 `hotkey` 用它快进 / 调音量），
 * 不是「用键盘在界面里挑控件」。
 */
const ARROW_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);

/**
 * 「焦点是指针给的」名单。
 *
 * 判断必须在**聚焦那一刻**做：等到方向键按下时，Chromium 已经把
 * `:focus-visible` 翻成 true 了（实测 keydown 派发时读到的就是 true），
 * 那时再问「这是不是键盘焦点」已经分不出鼠标残留与 Tab 进来——两者长得一样。
 * 所以记下「哪次聚焦发生在指针按压期间」，按键时只清这一批。
 */
const pointerFocused = new WeakSet<Element>();
let pointerPressed = false;

/**
 * 方向键别把「鼠标点过的按钮」点亮成键盘焦点环。
 *
 * 现场：点侧栏「播放」进播放页，焦点留在那个按钮上（鼠标给的焦点不画环）；
 * 接着按 ←/→ 想快进，Chromium 的 `:focus-visible` 启发式把这次按键当成键盘
 * 操作，于是侧栏图标被一个蓝框框住——看着像按键误触了界面。
 *
 * 这里把这类**残留焦点**交还 document。不碰的四类：
 * - 指针以外给的焦点（Tab / 程序化聚焦）——那正是无障碍要的指示器；
 * - 自己用方向键的控件（下拉 / 菜单 / 标签页，以及弹层里的焦点陷阱）；
 * - 非按钮元素（自绘的方向键控件，比如海报横排的滚动轨，它自己处理 ←/→）；
 * - 带修饰键的组合（Alt+← 是后退，另有拦截逻辑）。
 */
function dropStalePointerFocus(event: KeyboardEvent): void {
  if (!ARROW_KEYS.has(event.key)) {
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return;
  }
  const active = document.activeElement as HTMLElement | null;
  if (!active || active === document.body) {
    return;
  }
  if (!pointerFocused.has(active)) {
    return;
  }
  if (!active.matches("button, a")) {
    return;
  }
  if (
    active.closest(
      "[aria-haspopup], [role='combobox'], [role='tab'], [role='dialog'], [cmdk-root]",
    )
  ) {
    return;
  }
  pointerFocused.delete(active);
  active.blur();
}

function isDev(): boolean {
  return import.meta.env.DEV;
}

function isBlocked(event: KeyboardEvent): boolean {
  const key = event.key;
  const lower = key.toLowerCase();
  const ctrl = event.ctrlKey || event.metaKey;

  if (ctrl) {
    if (BLOCKED_CTRL_LETTERS.has(lower)) {
      return true;
    }
    if (ZOOM_KEYS.has(key)) {
      return true;
    }
    // 开发者工具（Ctrl+Shift+I / J / C）：只在 release 里挡，dev 要能用。
    if (event.shiftKey && (lower === "i" || lower === "j" || lower === "c") && !isDev()) {
      return true;
    }
    // Ctrl+R / Ctrl+Shift+R 是保留的强制刷新入口，这里刻意不拦。
    return false;
  }

  switch (key) {
    case "F5": // 刷新
    case "F3": // 页内查找
    case "F7": // 插入符浏览
      return true;
    case "F12":
      return !isDev();
    case "ArrowLeft":
    case "ArrowRight":
      // 后退 / 前进：桌面应用没有「上一页」。
      return event.altKey;
    default:
      return false;
  }
}

/** 在 window 上装一次；重复调用是幂等的（StrictMode / HMR 都安全）。 */
export function installWebviewGuards(): () => void {
  const onContextMenu = (event: MouseEvent) => {
    // 输入框也不弹：桌面端右键菜单入口是应用自己的 UI，不是 WebView 的。
    event.preventDefault();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // 先清残留焦点，再判拦截：两件事互不依赖，但顺序反了会让被拦截的键
    // （如 Alt+← 后退）跳过清理。
    dropStalePointerFocus(event);
    if (!isBlocked(event)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey) {
      event.preventDefault();
    }
  };

  const onDragOver = (event: DragEvent) => {
    event.preventDefault();
  };

  const onDrop = (event: DragEvent) => {
    // 拖进来的文件不当作「打开」，也就不会把当前页面顶掉。
    event.preventDefault();
  };

  const onAuxClick = (event: MouseEvent) => {
    // 中键：既不开新窗口，也不触发自动滚动。
    if (event.button === 1) {
      event.preventDefault();
    }
  };

  // 记下「焦点是指针给的」：按压期间发生的聚焦才算，Tab / 程序化聚焦不算。
  const onPointerDown = () => {
    pointerPressed = true;
  };
  const onPointerUp = () => {
    pointerPressed = false;
  };
  const onFocusIn = (event: FocusEvent) => {
    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }
    if (pointerPressed) {
      pointerFocused.add(target);
    } else {
      pointerFocused.delete(target);
    }
  };

  window.addEventListener("contextmenu", onContextMenu);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("wheel", onWheel, { passive: false });
  window.addEventListener("dragover", onDragOver);
  window.addEventListener("drop", onDrop);
  window.addEventListener("auxclick", onAuxClick);
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("pointerup", onPointerUp, true);
  window.addEventListener("pointercancel", onPointerUp, true);
  window.addEventListener("focusin", onFocusIn, true);

  return () => {
    window.removeEventListener("contextmenu", onContextMenu);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("wheel", onWheel);
    window.removeEventListener("dragover", onDragOver);
    window.removeEventListener("drop", onDrop);
    window.removeEventListener("auxclick", onAuxClick);
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointerup", onPointerUp, true);
    window.removeEventListener("pointercancel", onPointerUp, true);
    window.removeEventListener("focusin", onFocusIn, true);
  };
}
