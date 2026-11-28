/**
 * 不可靠源的模拟源站：同一份 HLS 素材，按场景注入「慢 / 5xx / 半截 / 死链」。
 *
 * 用法：SIM_SCENARIO=slow node tools/sim/origin.mjs
 * 端口：SIM_PORT（默认 18080）；素材目录：SIM_ASSET（默认 tools/.out/sim/asset）。
 * 每个请求打一行 JSON 到 stdout，供 runner 与反代日志对齐。
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const scenario = process.env.SIM_SCENARIO ?? "healthy";
const port = Number(process.env.SIM_PORT ?? 18080);
const assetDir = resolve(process.env.SIM_ASSET ?? "tools/.out/sim/asset");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const attempts = new Map();
const started = Date.now();

function note(entry) {
  process.stdout.write(JSON.stringify({ at: Date.now() - started, scenario, ...entry }) + "\n");
}

async function drip(res, buf, bytesPerSec) {
  const chunk = 8 * 1024;
  const delay = (chunk / bytesPerSec) * 1000;
  for (let i = 0; i < buf.length; i += chunk) {
    if (res.destroyed) return false;
    res.write(buf.subarray(i, i + chunk));
    await sleep(delay);
  }
  res.end();
  return true;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const name = url.pathname.replace(/^\/+/, "") || "index.m3u8";
  const attempt = (attempts.get(name) ?? 0) + 1;
  attempts.set(name, attempt);
  const startedAt = Date.now();
  const done = (extra) => note({ path: name, attempt, ms: Date.now() - startedAt, ...extra });

  try {
    if (name === "index.m3u8") {
      const body = await readFile(join(assetDir, "index.m3u8"));
      // 清单慢：首帧前那段「源侧响应较慢」的真实触发条件。
      if (scenario === "slowstart") {
        await sleep(9_000);
      }
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", "content-length": body.length });
      res.end(body);
      done({ outcome: "ok", bytes: body.length });
      return;
    }

    const file = join(assetDir, name);
    const body = await readFile(file);

    // 第二条分片起才动手：保证用户先看到画，再体验「看着看着坏了」。
    const coldEnough = name !== "seg0.ts";

    if (scenario === "dead" && coldEnough) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("stub: segment unavailable");
      done({ outcome: "500", bytes: 0 });
      return;
    }

    if (scenario === "blip504" && coldEnough && attempt === 1) {
      res.writeHead(504, { "content-type": "text/plain" });
      res.end("stub: gateway timeout");
      done({ outcome: "504", bytes: 0 });
      return;
    }

    res.writeHead(200, { "content-type": "video/mp2t", "content-length": body.length });

    if (scenario === "slow") {
      const finished = await drip(res, body, 15_000);
      done({ outcome: finished ? "ok-slow" : "client-gone", bytes: body.length });
      return;
    }

    if (scenario === "truncate" && name === "seg2.ts" && attempt === 1) {
      res.write(body.subarray(0, Math.floor(body.length / 2)));
      await sleep(120);
      res.destroy();
      done({ outcome: "truncated", bytes: Math.floor(body.length / 2) });
      return;
    }

    res.end(body);
    done({ outcome: "ok", bytes: body.length });
  } catch (err) {
    done({ outcome: "error", error: String(err) });
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

server.listen(port, "127.0.0.1", () => {
  process.stderr.write(`stub origin ${scenario} on http://127.0.0.1:${port}\n`);
});
