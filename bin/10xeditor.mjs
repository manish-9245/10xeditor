#!/usr/bin/env node
/**
 * One-command start for 10xeditor: daemon + studio, loopback only.
 *
 *   node bin/10xeditor.mjs [--port 4317] [--studio-port 5173]
 *                          [--no-open] [--no-studio] [--data-file <path>]
 *
 * No API key required. The daemon binds 127.0.0.1; the studio is served by
 * Vite when its dev dependencies are installed, otherwise we say so plainly
 * (the daemon itself serves JSON only, not the studio bundle).
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIN_NODE = [22, 18];

const HELP = `10xeditor — local-first AI media studio (no API key required)

Usage:
  node bin/10xeditor.mjs [options]

Options:
  --port <n>         Daemon port (default 4317, or $PORT)
  --studio-port <n>  Studio dev-server port (default 5173)
  --data-file <path> Persist projects to this JSON file (or $TENX_DATA_FILE)
  --no-studio        Start the daemon only
  --no-open          Do not open the studio in a browser
  --help, -h         Show this help

Everything binds 127.0.0.1 only. Ctrl-C stops daemon and studio.`;

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.PORT ?? 4317),
    studioPort: 5173,
    dataFile: process.env.TENX_DATA_FILE,
    studio: true,
    open: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.split("=", 2);
    const value = () => inline ?? argv[++i];
    switch (flag) {
      case "--help": case "-h": opts.help = true; break;
      case "--port": opts.port = Number(value()); break;
      case "--studio-port": opts.studioPort = Number(value()); break;
      case "--data-file": opts.dataFile = value(); break;
      case "--no-studio": opts.studio = false; break;
      case "--no-open": opts.open = false; break;
      default:
        console.error(`unknown option: ${arg}\n\n${HELP}`);
        process.exit(2);
    }
  }
  for (const [name, port] of [["--port", opts.port], ["--studio-port", opts.studioPort]]) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      console.error(`${name} must be a port number 1-65535`);
      process.exit(2);
    }
  }
  return opts;
}

function checkNode() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1])) {
    console.error(`10xeditor needs Node >= ${MIN_NODE.join(".")} (you have ${process.versions.node}).`);
    console.error("Install a current Node from https://nodejs.org and re-run.");
    process.exit(1);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probe(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
    return res.ok ? res : null;
  } catch {
    return null;
  }
}

/** Wait until `url` answers OK, the child exits, or we time out. */
async function waitFor(url, child, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`${label} exited early with code ${child.exitCode} (is the port already in use?)`);
    }
    if (await probe(url)) return true;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label} at ${url}`);
}

function openBrowser(url) {
  const cmd = process.platform === "darwin" ? "open"
    : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
  } catch {
    // Opening is a nicety; the URL is printed either way.
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    return;
  }
  checkNode();
  const children = [];
  let shuttingDown = false;
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const child of children) {
      if (child.exitCode === null) child.kill("SIGTERM");
    }
    setTimeout(() => process.exit(code), 300).unref();
  };
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  try {
    await boot(opts, children, () => shuttingDown, shutdown);
  } catch (e) {
    if (shuttingDown) return; // Ctrl-C during boot; shutdown() exits cleanly.
    shutdown(1);
    throw e;
  }
}

async function boot(opts, children, isShuttingDown, shutdown) {

  // --- Daemon ---
  const daemonUrl = `http://127.0.0.1:${opts.port}`;
  if (await probe(`${daemonUrl}/health`)) {
    console.log(`daemon: already running at ${daemonUrl} (reusing it)`);
  } else {
    const daemonEntry = join(ROOT, "apps", "daemon", "src", "index.ts");
    const daemon = spawn(process.execPath, [daemonEntry], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(opts.port),
        ...(opts.dataFile ? { TENX_DATA_FILE: resolve(opts.dataFile) } : {}),
      },
      stdio: "inherit",
    });
    children.push(daemon);
    daemon.on("exit", (code) => {
      if (!isShuttingDown()) {
        console.error(`daemon exited (code ${code ?? "signal"})`);
        shutdown(code ?? 1);
      }
    });
    await waitFor(`${daemonUrl}/health`, daemon, "daemon");
    console.log(`daemon: healthy at ${daemonUrl} (GET /health)`);
  }

  // --- Studio ---
  let studioUrl = null;
  if (opts.studio) {
    const viteName = process.platform === "win32" ? "vite.cmd" : "vite";
    // npm workspaces hoist deps to the root node_modules, so a correct
    // install may have no apps/studio/node_modules at all — check both.
    const viteCwdLocal = join(ROOT, "apps", "studio", "node_modules", ".bin", viteName);
    const viteRoot = join(ROOT, "node_modules", ".bin", viteName);
    const viteBin = existsSync(viteCwdLocal) ? viteCwdLocal : viteRoot;
    if (existsSync(viteBin)) {
      studioUrl = `http://127.0.0.1:${opts.studioPort}`;
      if (await probe(studioUrl)) {
        console.log(`studio: already running at ${studioUrl} (reusing it)`);
      } else {
        const vite = spawn(viteBin, ["--host", "127.0.0.1", "--port", String(opts.studioPort), "--strictPort"], {
          cwd: join(ROOT, "apps", "studio"),
          stdio: "inherit",
          shell: process.platform === "win32",
        });
        children.push(vite);
        vite.on("exit", (code) => {
          if (!isShuttingDown()) {
            console.error(`studio dev server exited (code ${code ?? "signal"})`);
            shutdown(code ?? 1);
          }
        });
        await waitFor(studioUrl, vite, "studio");
        console.log(`studio: ${studioUrl}`);
      }
    } else {
      console.log("studio: Vite is not installed, so the studio UI cannot be served yet.");
      console.log("        Run:  cd apps/studio && npm install");
      console.log("        Then re-run this command. (The daemon serves JSON only.)");
      if (existsSync(join(ROOT, "apps", "studio", "dist", "index.html"))) {
        console.log("        A prebuilt bundle exists in apps/studio/dist — serve it with");
        console.log("        `cd apps/studio && npm run preview` once dependencies are installed.");
      }
    }
  }

  const openUrl = studioUrl ?? daemonUrl;
  console.log(`\n10xeditor is up. Open ${openUrl}${studioUrl ? "" : " (daemon API)"} — no API key required. Ctrl-C to stop.`);
  if (opts.open && studioUrl) openBrowser(studioUrl);

  // Stay in the foreground until a child dies or we are signalled.
  await new Promise(() => {});
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
