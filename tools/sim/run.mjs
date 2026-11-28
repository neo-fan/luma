/**
 * 不可靠源的用户体验模拟器。
 *
 * 真链路：stub 源站（本机）→ 应用反代（127.0.0.1:9979）→ hls.js → ArtPlayer。
 * 每 250ms 采一次「用户此刻看得到什么」：转圈、卡顿提示、notice、错误卡。
 *
 * 用法：node tools/sim/run.mjs slow 40
 *       node tools/sim/run.mjs all 30
 *
 * 前置：窗口以 `LUMA_PROXY_ALLOW_LOCAL=1` 启动（stub 源站在本机回环上，
 * 常规配置的 allow_local=false 会把 127.0.0.1 判成非法目标直接 403）。
 * 反代端口默认从 dev 日志里读，日志不可用时用 SIM_PROXY_PORT 覆盖。
 */
import { spawn } from "node:child_process";
import { readFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ORIGIN_PORT = 18080;
const LOG_DIR = join(process.env.APPDATA ?? homedir(), "app.luma.dev", "logs");
const DAY = new Date().toISOString().slice(0, 10);

const scenario = process.argv[2] ?? "healthy";
const seconds = Number(process.argv[3] ?? 40);

const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

function proxyPort() {
  if (process.env.SIM_PROXY_PORT) return Number(process.env.SIM_PROXY_PORT);
  const text = stripAnsi(readFileSync("tools/.out/dev.log", "utf8"));
  const matches = [...text.matchAll(/local proxy listening on 127\.0\.0\.1\s+port=(\d+)/g)];
  if (!matches.length) throw new Error("dev 日志里没有反代端口（可用 SIM_PROXY_PORT 指定）");
  return Number(matches.at(-1)[1]);
}

function logSize(path) {
  return existsSync(path) ? statSync(path).size : 0;
}

function newLogLines(path, offset) {
  if (!existsSync(path)) return [];
  const buf = readFileSync(path);
  return stripAnsi(buf.subarray(offset).toString("utf8")).split("\n").filter(Boolean);
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.seq = 0;
    this.pending = new Map();
    this.ws.addEventListener("message", (e) => {
      const msg = JSON.parse(e.data);
      const resolve = this.pending.get(msg.id);
      if (resolve) {
        this.pending.delete(msg.id);
        resolve(msg);
      }
    });
  }
  async open() {
    await new Promise((r) => this.ws.addEventListener("open", r, { once: true }));
    return this;
  }
  send(method, params = {}) {
    return new Promise((resolve) => {
      const id = ++this.seq;
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const reply = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (reply.result?.exceptionDetails) {
      throw new Error(JSON.stringify(reply.result.exceptionDetails).slice(0, 400));
    }
    return reply.result?.result?.value;
  }
}

const SAMPLE = `(() => {
  const root = document.querySelector(".art-video-player");
  const hint = root?.querySelector(".player-stall-hint");
  const video = root?.querySelector("video");
  const notice = root?.querySelector(".art-notice")?.textContent?.trim() ?? "";
  const statusNode = document.querySelector(".player-status.is-error");
  const busyNode = document.querySelector(".player-status.is-busy");
  const status = statusNode?.textContent?.replace(/\\s+/g, " ").trim() ?? "";
  return {
    loading: root?.classList.contains("art-loading-show") ?? null,
    hint: hint && getComputedStyle(hint).opacity !== "0" ? hint.textContent : "",
    paused: video?.paused ?? null,
    ct: video ? Math.round(video.currentTime * 10) / 10 : null,
    rs: video?.readyState ?? null,
    notice,
    status,
    busy: busyNode?.textContent?.replace(/\\s+/g, " ").trim() ?? "",
    action: [...document.querySelectorAll(".player-status.is-error button")]
      .map((b) => b.textContent.trim())
      .filter(Boolean),
  };
})()`;

async function waitForOrigin() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${ORIGIN_PORT}/index.m3u8`);
      if (res.ok) return;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("stub 源站没起来");
}

async function runOne(name, durationSec) {
  const origin = spawn(process.execPath, ["tools/sim/origin.mjs"], {
    env: { ...process.env, SIM_SCENARIO: name, SIM_PORT: String(ORIGIN_PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const originLines = [];
  origin.stdout.setEncoding("utf8");
  origin.stdout.on("data", (chunk) => {
    for (const line of chunk.split("\n").filter(Boolean)) originLines.push(JSON.parse(line));
  });

  const vodId = process.env.SIM_RESUME ? name : `${name}-${Date.now()}`;
  const port = proxyPort();
  const playlist = `http://127.0.0.1:${ORIGIN_PORT}/index.m3u8`;
  const proxied = `http://127.0.0.1:${port}/proxy?url=${encodeURIComponent(playlist)}`;

  const appLog = join(LOG_DIR, "app", `luma.${DAY}.log`);
  const uiLog = join(LOG_DIR, "ui", `ui.${DAY}.log`);
  const offsets = { app: logSize(appLog), ui: logSize(uiLog) };

  const targets = await (await fetch("http://127.0.0.1:9222/json/list")).json();
  const page = targets.find((t) => t.type === "page" && /localhost:1420/.test(t.url));
  const cdp = await new Cdp(page.webSocketDebuggerUrl).open();
  await cdp.send("Runtime.enable");

  await waitForOrigin();
  await cdp.eval(`(async () => {
    const store = await import("/src/stores/appStore.ts");
    store.useAppStore.setState({ playSession: null });
    store.useAppStore.getState().openPlaySession({
      siteKey: "stub", vodId: "${vodId}", vodName: "模拟 · ${name}", episodeName: "第1集",
      playUrl: ${JSON.stringify(proxied)}, playFrom: "stub",
    });
    return "ok";
  })()`);

  const samples = [];
  const started = Date.now();
  while (Date.now() - started < durationSec * 1000) {
    const state = await cdp.eval(SAMPLE);
    samples.push({ t: (Date.now() - started) / 1000, ...state });
    await new Promise((r) => setTimeout(r, 250));
  }

  await cdp.eval(`(async () => {
    const store = await import("/src/stores/appStore.ts");
    store.useAppStore.setState({ playSession: null });
    location.hash = "#/";
    return "closed";
  })()`);
  cdp.ws.close();
  origin.kill();

  const appLines = newLogLines(appLog, offsets.app);
  const uiLines = newLogLines(uiLog, offsets.ui);

  return { ...summarize(name, samples, { originLines, appLines, uiLines }), samples };
}

function summarize(name, samples, extra) {
  const first = (pred) => samples.find(pred)?.t ?? null;
  const stalling = [];
  let episode = null;
  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1];
    const cur = samples[i];
    const frozen = prev.ct !== null && cur.ct === prev.ct && cur.paused === false;
    if (frozen && cur.ct > 0) {
      if (!episode) episode = { from: cur.t, ct: cur.ct };
    } else if (episode) {
      if (cur.t - episode.from >= 0.8) stalling.push({ ...episode, to: cur.t, seconds: +(cur.t - episode.from).toFixed(1) });
      episode = null;
    }
  }
  if (episode) stalling.push({ ...episode, to: samples.at(-1).t, seconds: +(samples.at(-1).t - episode.from).toFixed(1) });

  const hintSeen = samples.filter((s) => s.hint);
  const notices = [...new Set(samples.map((s) => s.notice).filter(Boolean))];
  const statusSeen = samples.filter((s) => s.status);

  const cts = samples.map((s) => s.ct).filter((v) => v !== null);
  return {
    scenario: name,
    samples: samples.length,
    firstFrameAt: first((s) => s.ct !== null && s.ct > 0.2),
    lastPosition: cts.at(-1) ?? null,
    reachedEnd: (cts.at(-1) ?? 0) >= 23,
    loadingVisibleRatio: +(
      samples.filter((s) => s.loading).length / Math.max(1, samples.length)
    ).toFixed(2),
    stalls: stalling,
    stallTotal: +stalling.reduce((n, s) => n + s.seconds, 0).toFixed(1),
    hintFrom: hintSeen[0]?.t ?? null,
    hintTexts: [...new Set(hintSeen.map((s) => s.hint))].slice(0, 6),
    hintCoverage: +(hintSeen.length / Math.max(1, samples.length)).toFixed(2),
    notices,
    errorCardAt: statusSeen[0]?.t ?? null,
    errorText: statusSeen[0]?.status ?? "",
    errorActions: [...new Set(statusSeen.flatMap((s) => s.action))],
    origin: extra.originLines.map((l) => `${l.path}#${l.attempt} ${l.outcome} ${l.ms}ms`),
    logs: [...extra.appLines, ...extra.uiLines]
      .filter((line) => /stall|hls|proxy|fatal|upstream|504|500/.test(line))
      .map((line) => line.replace(/^.*?(INFO|WARN|ERROR)/, "$1").slice(0, 150)),
  };
}

function printTimeline(name, samples) {
  let last = "";
  const rows = [];
  for (const s of samples) {
    const key = [s.loading, s.hint, s.ct, s.paused, s.notice, s.status, s.busy].join("|");
    if (key === last) continue;
    last = key;
    rows.push(
      `${String(s.t.toFixed(1)).padStart(5)}s  ct=${String(s.ct).padStart(4)}  paused=${s.paused}  loading=${s.loading}  hint="${s.hint}"` +
        (s.notice ? `  notice="${s.notice}"` : "") +
        (s.busy ? `  busy="${s.busy.slice(0, 40)}"` : "") +
        (s.status ? `  ERROR="${s.status.slice(0, 60)}"` : ""),
    );
  }
  return rows;
}

const scenarios = scenario === "all" ? ["healthy", "slow", "blip504", "truncate", "dead"] : [scenario];
for (const name of scenarios) {
  console.log(`\n===== ${name} =====`);
  const result = await runOne(name, seconds);
  const { samples, ...summary } = result;
  console.log("-- 关键指标 --");
  console.log(JSON.stringify(summary, null, 2));
  if (process.env.SIM_TIMELINE) {
    console.log("-- 时间线（变化点）--");
    for (const row of printTimeline(name, samples)) console.log(row);
  }
}
