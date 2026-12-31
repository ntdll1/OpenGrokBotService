#!/usr/bin/env node
/**
 * Isolated Xvfb (>= :99) + ffmpeg x11grab visual screenshot utility.
 * Never touches active host X11 displays (:1..:4, :50, :80, :97, :98) and kills only its own PIDs.
 *
 * Usage:
 *   node tools/render-stage-screenshot.mjs --url http://127.0.0.1:28443/loginDeepControl --out artifacts/screenshots/v0.1.0/m1-t3-login.png
 *   node tools/render-stage-screenshot.mjs --html /tmp/report.html --out artifacts/screenshots/v0.1.0/m1-t1-core.png
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function findFreeDisplay(minDisplay = 99, maxDisplay = 189) {
  for (let d = minDisplay; d <= maxDisplay; d++) {
    const sock = `/tmp/.X11-unix/X${d}`;
    const lock = `/tmp/.X${d}-lock`;
    if (!fs.existsSync(sock) && !fs.existsSync(lock)) {
      return d;
    }
  }
  throw new Error(`No free X11 display found in :${minDisplay}..:${maxDisplay}`);
}

export async function captureUrlOnIsolatedXvfb({ targetUrl, outPath, width = 1440, height = 900, settleMs = 1800 }) {
  const displayNum = findFreeDisplay(99 + Math.floor(Math.random() * 40), 199);
  const display = `:${displayNum}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ogbs-xvfb-${displayNum}-`));
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });

  const xvfb = spawn("/usr/bin/Xvfb", [display, "-screen", "0", `${width}x${height}x24`, "-nolisten", "tcp"], {
    stdio: "ignore",
  });

  let chrome;
  try {
    for (let i = 0; i < 30; i++) {
      if (fs.existsSync(`/tmp/.X11-unix/X${displayNum}`)) break;
      await sleep(100);
    }

    chrome = spawn(
      "/usr/bin/google-chrome",
      [
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        `--user-data-dir=${path.join(tmpDir, "chrome-profile")}`,
        `--window-size=${width},${height}`,
        "--window-position=0,0",
        "--app=" + targetUrl,
      ],
      {
        env: { ...process.env, DISPLAY: display, XDG_CONFIG_HOME: path.join(tmpDir, "xdg") },
        stdio: "ignore",
      },
    );

    await sleep(settleMs);

    execFileSync(
      "/usr/bin/ffmpeg",
      ["-y", "-loglevel", "error", "-f", "x11grab", "-video_size", `${width}x${height}`, "-i", display, "-frames:v", "1", path.resolve(outPath)],
      { stdio: "inherit" },
    );
  } finally {
    if (chrome?.pid) {
      try { process.kill(chrome.pid, "SIGKILL"); } catch {}
    }
    if (xvfb.pid) {
      try { process.kill(xvfb.pid, "SIGTERM"); } catch {}
    }
    await sleep(150);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const idx = args.indexOf(flag);
    return idx !== -1 ? args[idx + 1] : undefined;
  };
  const htmlPath = getArg("--html");
  const rawUrl = getArg("--url") ?? (htmlPath ? pathToFileURL(path.resolve(htmlPath)).href : undefined);
  const outPath = getArg("--out");
  const settleMs = Number.parseInt(getArg("--settle-ms") ?? "1800", 10);
  if (!rawUrl || !outPath) {
    console.error("Usage: node tools/render-stage-screenshot.mjs (--url <url> | --html <file>) --out <png>");
    process.exit(1);
  }
  await captureUrlOnIsolatedXvfb({ targetUrl: rawUrl, outPath, settleMs });
  console.log(`Captured isolated Xvfb screenshot -> ${path.resolve(outPath)}`);
}
