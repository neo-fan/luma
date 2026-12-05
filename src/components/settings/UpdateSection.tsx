import { useEffect, useState, useSyncExternalStore } from "react";
import ConfirmDialog from "../ConfirmDialog";
import ErrorBar from "../ErrorBar";
import { api, errorMessage } from "../../lib/invoke";
import { log } from "../../lib/logger";
import {
  channelLabel,
  percentOf,
} from "../../lib/updateProgress";
import {
  adoptRunning,
  beginDownload,
  completeDownload,
  connectProgress,
  failDownload,
  getDownloadState,
  subscribeDownload,
} from "../../lib/updateDownloadStore";
import { readUpdatePrefs, writeUpdatePrefs } from "../../lib/updatePrefs";
import { APP_VERSION, IS_DEV_BUILD, formatVersion } from "../../lib/version";
import type { UpdateInfo } from "../../types/luma";
import { formatBytes } from "./settingsShared";

/** 更新阶段：idle → checking/downloading → ready → installing（应用即将退出）。 */
type Phase = "idle" | "checking" | "downloading" | "ready" | "installing";

/**
 * 关于与更新。
 *
 * 两个入口共用同一份后端缓存：启动时静默检查与这里的「检查更新」都走
 * `update_check`，10 分钟内不会重复打代理。界面只在用户主动点击时才报错，
 * 进入页面时的自动查询失败保持静默——否则每次进设置都要看一条红条。
 */
export default function UpdateSection() {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  /**
   * checking / installing 是纯界面瞬时态；downloading / ready 属于「下载会话」，
   * 存在模块级 store 里——切到别的路由后端仍在传字节，回来要接着显示同一份
   * 进度，而不是复位成 idle 再撞「已经有一个下载在进行」。
   */
  const [ui, setUi] = useState<"idle" | "checking" | "installing">("idle");
  const session = useSyncExternalStore(subscribeDownload, getDownloadState);
  const phase: Phase =
    ui === "checking" ? "checking" : ui === "installing" ? "installing" : session.phase;
  // 进度存成「合并后的视图」：同一通道内单调不减，换通道才允许重置，
  // 重置那一帧用 rewound 标记，界面直接落位而不是从高位滑回 0。
  const view = session.view;
  const installer = session.installer;
  const [tip, setTip] = useState("");
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [prefs, setPrefs] = useState(readUpdatePrefs);

  // 进度订阅**整个会话只接一次**，且不随组件卸载退订：切到别的路由时后端
  // 还在下载，事件要照常合并进 store，回设置页才是同一条进度。
  useEffect(() => {
    connectProgress((onProgress) => {
      void api.onUpdateProgress(onProgress).catch(() => {
        // 事件订阅失败不影响主流程：进度条退化为不确定态。
      });
    });
  }, []);

  // 进页面先读一次缓存结果（后端 10 分钟 TTL），失败不打扰用户。
  useEffect(() => {
    let alive = true;
    void api
      .updateCheck(false)
      .then((value) => {
        if (alive) {
          setInfo(value);
        }
      })
      .catch(() => {
        // 静默：用户还没主动要求检查。
      });
    return () => {
      alive = false;
    };
  }, []);

  const check = async () => {
    if (phase === "checking" || phase === "downloading") {
      return;
    }
    setUi("checking");
    setError("");
    setTip("");
    try {
      const value = await api.updateCheck(true);
      setInfo(value);
      setPrefs(writeUpdatePrefs({ lastCheckAt: Date.now() }));
      setTip(
        value.hasUpdate
          ? `发现新版本 ${formatVersion(value.latest)}`
          : `已是最新版本（${formatVersion(value.current)}）`,
      );
      log.info("update check", { current: value.current, latest: value.latest });
    } catch (err) {
      setError(`检查更新失败：${errorMessage(err)}`);
      log.warn("update check failed", { message: errorMessage(err) });
    } finally {
      setUi("idle");
    }
  };

  const download = async () => {
    if (phase === "downloading") {
      return;
    }
    // 不先造一个 0%：第一条进度事件到达前显示「正在连接更新服务器」，
    // 比特意画一根空条再让它突然跳到 30% 更像实话。
    beginDownload();
    setError("");
    setTip("");
    try {
      const path = await api.updateDownload();
      completeDownload(path);
      setTip(
        IS_DEV_BUILD
          ? "安装包已下载并校验通过。调试构建不执行安装，请用正式版验证流程。"
          : "安装包已下载并校验通过，点击「立即安装」继续。",
      );
      log.info("update downloaded", { path });
    } catch (err) {
      const message = errorMessage(err);
      // 后端互斥闸门还亮着：说明有下载在跑，界面只是不知道。切到下载中
      // 继续接收事件，而不是让用户对着「已经有一个下载在进行」反复点。
      if (message.includes("已经有一个下载在进行")) {
        adoptRunning();
        setTip("上一次的下载仍在进行，进度会继续显示在这里。");
      } else {
        failDownload();
        setError(`下载失败：${message}`);
      }
      log.warn("update download failed", { message });
    }
  };

  const install = async () => {
    if (phase === "installing") {
      return;
    }
    setConfirming(false);
    if (!installer) {
      return;
    }
    setUi("installing");
    setError("");
    setTip("");
    // 静默/被动安装期间应用必须退出，界面没有机会再更新。记下目标版本，
    // 下次启动据此回执更新结果。
    writeUpdatePrefs({ pendingVersion: info?.latest ?? "" });
    try {
      // 先让「正在安装」面板画出来：后端启动安装器后只等 1.2 秒就退出窗口，
      // 点完确认立刻调用会让人觉得「什么都没发生窗口就没了」。
      await new Promise((resolve) => window.setTimeout(resolve, 700));
      await api.updateInstall(installer);
      // 正常路径下应用会立刻退出，这里不会继续执行。
      setTip("安装程序已启动，Luma 会在安装完成后自动重新打开。");
    } catch (err) {
      // 安装根本没启动，撤销标记，下次启动不要误报失败。
      writeUpdatePrefs({ pendingVersion: "" });
      setUi("idle");
      setError(`启动安装失败：${errorMessage(err)}`);
    }
  };

  const progress = view?.progress ?? null;
  const percent = percentOf(progress);

  const statusText =
    phase === "checking"
      ? "正在检查更新…"
      : phase === "downloading"
        ? progress
          ? "正在下载更新"
          : "正在连接更新服务器…"
        : phase === "installing"
          ? "正在启动安装程序，稍后会自动重新打开…"
          : "";

  const latestLabel = info ? formatVersion(info.latest) : "尚未检查";

  return (
    <div className="settings-block">
      <h2 className="section-title">关于与更新</h2>
      <p className="settings-line">
        从 GitHub Release 检查新版本，安装包按「GitHub 加速」里选择的通道下载，
        校验 SHA256 后启动安装程序并显示安装进度；Luma 会先退出，安装完成后自动重新打开。
      </p>

      <div className="settings-kv">
        <span>当前版本</span>
        <code>{formatVersion(APP_VERSION)}</code>
        <span>最新版本</span>
        <code>{latestLabel}</code>
        <span>更新通道</span>
        <code>
          {info
            ? info.source
              ? `加速 ${info.source}`
              : "直连 GitHub"
            : "检查后显示"}
        </code>
        {info?.hasUpdate && info.size > 0 ? (
          <>
            <span>安装包</span>
            <code>
              {info.assetName} · {formatBytes(info.size)}
            </code>
          </>
        ) : null}
      </div>

      <label className="filter-toggle update-auto">
        <input
          type="checkbox"
          checked={prefs.autoCheck}
          onChange={(event) => {
            setPrefs(writeUpdatePrefs({ autoCheck: event.target.checked }));
          }}
        />
        <span className="update-auto__text">
          <span>启动时自动检查</span>
          <span className="update-auto__note">
            每天最多一次；发现新版本只在侧栏轻提示，不打断播放。
          </span>
        </span>
      </label>

      {error ? <ErrorBar message={error} /> : null}

      <div className="settings-actions">
        <button
          type="button"
          className="btn"
          disabled={phase === "checking" || phase === "downloading" || phase === "installing"}
          onClick={() => void check()}
        >
          {phase === "checking" ? (
            <>
              <span className="update-spinner" aria-hidden="true" />
              检查中…
            </>
          ) : (
            "检查更新"
          )}
        </button>
        {info?.hasUpdate && phase !== "ready" ? (
          <button
            type="button"
            className="btn btn--primary"
            disabled={phase === "downloading" || phase === "installing"}
            onClick={() => void download()}
          >
            {phase === "downloading" ? (
              <>
                <span className="update-spinner" aria-hidden="true" />
                下载中…
              </>
            ) : (
              "下载更新"
            )}
          </button>
        ) : null}
        {phase === "ready" && !IS_DEV_BUILD ? (
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => setConfirming(true)}
          >
            立即安装
          </button>
        ) : null}
      </div>

      {statusText ? (
        <div className="update-status" role="status" aria-live="polite">
          <span className="update-spinner" aria-hidden="true" />
          <span>{statusText}</span>
        </div>
      ) : null}

      {/* 换通道不是异常：第一条通道中途断流，后端会带着已下字节去下一条续传。
          必须把「第几次尝试、走的哪条通道、是续传还是重下」说出来，否则用户
          看到的只是一根莫名其妙的进度条。 */}
      {phase === "downloading" && progress && progress.attempt > 1 ? (
        <p className="update-retry">
          第 {progress.attempt}/{progress.attempts} 次尝试 · {channelLabel(progress.source)}
          {progress.resumed
            ? `，已从 ${formatBytes(progress.downloaded)} 续传`
            : "，从头下载"}
        </p>
      ) : null}

      {phase === "downloading" ? (
        <div
          className={
            view?.rewound ? "update-progress update-progress--rewound" : "update-progress"
          }
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={progress ? `${percent}%` : "正在连接"}
        >
          <span className="update-progress__bar" style={{ width: `${percent}%` }} />
          <span className="update-progress__text">
            {progress
              ? `${formatBytes(progress.downloaded)} / ${formatBytes(progress.total)} · ${percent}%`
              : "正在连接…"}
          </span>
        </div>
      ) : null}

      {/* 安装期间进度由 NSIS 自己的窗口显示（passive 模式），应用马上要退出，
          这里只能表示「正在交接」，并把接下来会发生什么说清楚。 */}
      {phase === "installing" ? (
        <div className="update-installing">
          <div
            className="update-progress update-progress--indeterminate"
            role="progressbar"
            aria-valuetext="正在安装"
          >
            <span className="update-progress__bar" />
          </div>
          <p className="update-installing__note">
            安装进度显示在系统安装窗口里。Luma 会先退出，安装完成后自动重新打开，无需手动启动。
          </p>
        </div>
      ) : null}

      {tip ? (
        <p className="tip tip--ok">{tip}</p>
      ) : phase === "ready" ? (
        // 切走路由再回来时组件 state 已重置，会话里却还躺着已校验的安装包；
        // 把结论重新说出来，别让用户面对一个「立即安装」按钮却不知道它在等什么。
        <p className="tip tip--ok">
          {IS_DEV_BUILD
            ? "安装包已下载并校验通过。调试构建不执行安装，请用正式版验证流程。"
            : "安装包已下载并校验通过，点击「立即安装」继续。"}
        </p>
      ) : null}

      {/* 更新说明来自 CHANGELOG，纯文本展示：不渲染 markdown，避免源站内容进 DOM。 */}
      {info?.hasUpdate && info.notes ? (
        <details className="update-notes">
          <summary>更新说明</summary>
          <pre>{info.notes}</pre>
        </details>
      ) : null}

      {IS_DEV_BUILD ? (
        <p className="settings-line">
          当前是调试构建：可以检查与下载，但不会执行安装（会覆盖正式版安装目录）。
        </p>
      ) : null}

      <ConfirmDialog
        open={confirming}
        title="安装新版本"
        message={
          info
            ? `应用将退出并安装 ${formatVersion(info.latest)}，安装进度显示在系统安装窗口里，完成后 Luma 会自动重新打开。`
            : "应用将退出并安装新版本，安装完成后 Luma 会自动重新打开。"
        }
        confirmText="安装并退出"
        onConfirm={() => void install()}
        onCancel={() => setConfirming(false)}
      />
    </div>
  );
}
