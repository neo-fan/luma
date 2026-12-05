/**
 * 组件接线契约：下载状态必须挂在模块级 store 上，而不是组件 state。
 *
 * 回归对象是「切一次路由，下载就看起来没了，再点又撞『已经有一个下载在进行』」。
 * 行为本身由 `updateDownloadStore.test.ts` 钉住；这里只钉接线——因为最容易
 * 复发的一步是把进度事件又写回组件 effect 并在卸载时退订。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  resolve(__dirname, "../components/settings/UpdateSection.tsx"),
  "utf8",
);

describe("UpdateSection 的下载状态接线", () => {
  it("从模块级 store 读状态，而不是组件 useState", () => {
    expect(source).toContain("useSyncExternalStore(subscribeDownload, getDownloadState)");
    expect(source).not.toMatch(/const \[phase, setPhase\]/);
    expect(source).not.toMatch(/const \[view, setView\]/);
  });

  it("进度订阅整会话只接一次，卸载不主动退订", () => {
    expect(source).toContain("connectProgress(");
    // 卸载即退订会让后端仍在传的字节失去观察者——正是这次要修的行为。
    const effect = source.slice(source.indexOf("connectProgress("), source.indexOf("connectProgress(") + 700);
    expect(effect).not.toContain("off?.()");
    expect(effect).not.toContain("unlisten()");
  });

  it("后端报「已经有一个下载在进行」时接管为下载中，而不是停在错误上", () => {
    expect(source).toContain("已经有一个下载在进行");
    expect(source).toContain("adoptRunning()");
  });
});
