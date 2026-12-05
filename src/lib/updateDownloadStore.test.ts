import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateProgress } from "../types/luma";
import {
  adoptRunning,
  applyProgress,
  beginDownload,
  completeDownload,
  connectProgress,
  failDownload,
  getDownloadState,
  resetDownloadStateForTest,
  subscribeDownload,
} from "./updateDownloadStore";

const progress = (over: Partial<UpdateProgress> = {}): UpdateProgress => ({
  downloaded: 0,
  total: 1000,
  attempt: 1,
  attempts: 3,
  source: "",
  resumed: false,
  ...over,
});

describe("updateDownloadStore", () => {
  beforeEach(() => {
    resetDownloadStateForTest();
  });

  it("开始下载会清掉上一轮的进度与安装包", () => {
    completeDownload("/tmp/a.exe");
    beginDownload();
    expect(getDownloadState()).toEqual({ phase: "downloading", view: null, installer: "" });
  });

  it("进度事件先于界面到达时，以事件为准进入下载中", () => {
    // 场景：下载在本次订阅建立前就开始了，或 store 被重置过。
    applyProgress(progress({ downloaded: 300 }));
    const state = getDownloadState();
    expect(state.phase).toBe("downloading");
    expect(state.view?.progress.downloaded).toBe(300);
  });

  it("同一通道内进度单调不减（乱序/重复投递不许回退）", () => {
    applyProgress(progress({ downloaded: 600 }));
    applyProgress(progress({ downloaded: 200 }));
    expect(getDownloadState().view?.progress.downloaded).toBe(600);
    expect(getDownloadState().view?.rewound).toBe(false);
  });

  it("换通道才允许回退，并标记 rewound", () => {
    applyProgress(progress({ downloaded: 600 }));
    applyProgress(progress({ downloaded: 0, attempt: 2 }));
    const view = getDownloadState().view;
    expect(view?.progress.downloaded).toBe(0);
    expect(view?.rewound).toBe(true);
  });

  it("完成后保留进度与安装包路径，迟到的进度事件不再改动状态", () => {
    applyProgress(progress({ downloaded: 1000 }));
    completeDownload("/tmp/Luma_2.3.5_x64-setup.exe");
    const done = getDownloadState();
    expect(done.phase).toBe("ready");
    expect(done.installer).toContain("Luma_2.3.5");
    applyProgress(progress({ downloaded: 10, attempt: 2 }));
    expect(getDownloadState()).toBe(done);
  });

  it("后端说「已经有一个下载在进行」时接管为下载中，且不清空已有进度", () => {
    applyProgress(progress({ downloaded: 420 }));
    adoptRunning();
    expect(getDownloadState().phase).toBe("downloading");
    expect(getDownloadState().view?.progress.downloaded).toBe(420);
  });

  it("失败回到 idle，不留可用安装包", () => {
    beginDownload();
    failDownload();
    expect(getDownloadState()).toEqual({ phase: "idle", view: null, installer: "" });
  });

  it("订阅者收到通知；退订后不再收到", () => {
    const seen = vi.fn();
    const off = subscribeDownload(seen);
    beginDownload();
    expect(seen).toHaveBeenCalledTimes(1);
    off();
    applyProgress(progress());
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("进度源只接一次，组件反复挂载也不会重复订阅", () => {
    const connect = vi.fn();
    connectProgress(connect);
    connectProgress(connect);
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
