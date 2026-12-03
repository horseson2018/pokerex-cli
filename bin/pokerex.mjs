#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { renderTerminalQR } from "../cli/qr.mjs";
import {
  COMPANION_ROOT,
  LAUNCH_AGENT_LABEL,
  adminRequest,
  buildRuntimeConfig,
  detectLanIP,
  detectRexSocket,
  enrichedEnv,
  ensureConfig,
  ensureKeytool,
  ensureMenubarApp,
  installLaunchAgent,
  isRunning,
  launchAgentLoaded,
  paths,
  saveConfig,
  startDaemon,
  stateDir,
  stopService,
  uninstallLaunchAgent,
} from "../cli/runtime.mjs";

const PKG = JSON.parse(
  readFileSync(join(COMPANION_ROOT, "package.json"), "utf8"),
);
const USE_COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const c = {
  bold: (s) => (USE_COLOR ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s) => (USE_COLOR ? `\x1b[2m${s}\x1b[0m` : s),
  green: (s) => (USE_COLOR ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s) => (USE_COLOR ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s) => (USE_COLOR ? `\x1b[31m${s}\x1b[0m` : s),
  cyan: (s) => (USE_COLOR ? `\x1b[36m${s}\x1b[0m` : s),
};

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (
          ["port", "bind", "name", "rex", "lines", "n"].includes(key) &&
          next &&
          !next.startsWith("-")
        ) {
          flags[key] = argv[++i];
        } else {
          flags[key] = true;
        }
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      const short = arg.slice(1);
      if (short === "f") flags.foreground = true;
      else if (short === "v" || short === "V") flags.version = true;
      else if (short === "h") flags.help = true;
      else if (short === "n" && argv[i + 1]) flags.lines = argv[++i];
      else flags[short] = true;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ${min % 60}m`;
  return `${Math.floor(hr / 24)}d ${hr % 24}h`;
}

function copyToClipboard(text) {
  execFileSync("/usr/bin/pbcopy", [], { input: text });
}

function printHelp() {
  console.log(`${c.bold("Pokerex CLI")} ${c.dim(`v${PKG.version}`)} — Mac Rex mobile companion

${c.bold("Usage:")}
  pokerex <command> [options]

${c.bold("Service:")}
  ${c.cyan("start")} (up)       Start the companion service in the background
                   ${c.dim("--foreground, -f  Run interactively (p: pairing QR, y: approve pairing)")}
                   ${c.dim("--pair            Show a pairing QR on startup   --menubar  Open the menu bar app")}
                   ${c.dim("--port <port>     --bind <IP>   --name <name>")}
  ${c.cyan("stop")} (down)      Stop the companion service
  ${c.cyan("restart")}          Restart the service (accepts all start options)
  ${c.cyan("status")}           Show service status, network address, devices, and pending requests ${c.dim("[--json]")}
  ${c.cyan("logs")}             View service logs ${c.dim("[-f|--follow] [-n <lines>]")}
  ${c.cyan("service")}          Manage the macOS LaunchAgent
                   ${c.dim("pokerex service install | uninstall | status")}

${c.bold("Pairing and devices:")}
  ${c.cyan("pair")}             Show a QR code and approve iPhone pairing requests
                   ${c.dim("--no-qr  Hide the QR code   --copy  Copy the invitation   --json")}
                   ${c.dim("pokerex pair allow [handle] | deny [handle]")}
  ${c.cyan("devices")}          List or revoke paired devices
                   ${c.dim("pokerex devices [list] | revoke <id|name>")}

${c.bold("Configuration and diagnostics:")}
  ${c.cyan("projects")}         Manage project directories available to the iPhone
                   ${c.dim("pokerex projects [list] | add <directory> | remove <directory>")}
  ${c.cyan("remote")}           Manage remote relay access
                   ${c.dim("pokerex remote [status] | on | off | set <config.json>")}
  ${c.cyan("doctor")}           Check Node.js, Rex, networking, and service status
`);
}

function printStatus(st, { asJson = false } = {}) {
  if (asJson) {
    console.log(
      JSON.stringify(
        { running: !!st, launchAgent: launchAgentLoaded(), ...(st ?? {}) },
        null,
        2,
      ),
    );
    return;
  }
  const p = paths();
  const agent = launchAgentLoaded();
  if (!st) {
    console.log(`${c.yellow("●")} Pokerex companion service ${c.bold("stopped")}`);
    console.log(`  ${c.dim("LaunchAgent:")} ${agent ? "loaded" : "not installed"}`);
    console.log(`  ${c.dim("Start:")}    pokerex start`);
    return;
  }
  const up = st.startedAt ? formatDuration(Date.now() - st.startedAt) : "-";
  console.log(`${c.green("●")} Pokerex companion service ${c.bold("running")}`);
  console.log(`  ${c.dim("Device name:")}    ${st.name}`);
  console.log(`  ${c.dim("Address:")}    ${c.cyan(st.url)}`);
  console.log(`  ${c.dim("PID:")}    ${st.pid ?? "-"}  ${c.dim(`(uptime ${up})`)}`);
  console.log(`  ${c.dim("Mac ID:")}    ${st.mac}`);
  console.log(`  ${c.dim("Rex socket:")}    ${st.rex || "-"}`);
  console.log(`  ${c.dim("Start at login:")}    ${agent ? c.green("enabled") : "disabled"}`);
  console.log(
    `  ${c.dim("Remote relay:")}    ${st.remote ? c.green("enabled") + (st.remoteURL ? ` (${st.remoteURL})` : "") : "disabled"}`,
  );
  console.log(
    `  ${c.dim("Paired devices:")}  ${st.devices?.length ?? 0} ${
      st.devices?.length
        ? " (" + st.devices.map((d) => d.name || "iPhone").join(", ") + ")"
        : ""
    }`,
  );
  if (st.pending?.length) {
    console.log();
    console.log(c.yellow(`  Pending pairing requests (${st.pending.length}):`));
    for (const req of st.pending) {
      console.log(
        `    • ${c.bold(req.name || "iPhone")}  Verification code: ${c.bold(req.code)}  ${c.dim(`(handle: ${req.handle})`)}`,
      );
    }
    console.log(`    To approve pairing, run ${c.cyan("pokerex pair allow")}`);
  }
  console.log(`  ${c.dim("Log file:")}    ${p.logFile}`);
}

async function showInlineInvite() {
  const updated = await adminRequest("invite");
  const invite = updated.invite;
  if (!invite) throw Error("Could not create a pairing invitation");
  const inviteText = JSON.stringify(invite);
  console.log();
  console.log(
    `${c.bold("Pairing QR code")}  ${c.dim(`· ${updated.name} · ${updated.url} · Expires at ${new Date(invite.expires).toLocaleTimeString("en-US")}`)}`,
  );
  console.log(renderTerminalQR(inviteText));
  console.log(
    `  ${c.dim("Scan in Pokerex on your iPhone or select this Mac under Nearby Macs. Press y to approve the request.")}`,
  );
  console.log();
}

async function cmdStart(flags) {
  const opts = {
    port: flags.port,
    bind: flags.bind,
    name: flags.name,
    rex: flags.rex,
    menubar: !!flags.menubar,
  };
  if (!flags.foreground) {
    const { alreadyRunning, status } = await startDaemon(opts);
    if (alreadyRunning) {
      console.log(
        `${c.green("●")} Pokerex is already running ${c.dim(`(PID ${status.pid ?? "-"})`)} · ${c.cyan(status.url)}`,
      );
    } else {
      console.log(
        `${c.green("✓")} Pokerex started in the background · ${c.cyan(status.url)} ${c.dim(`(PID ${status.pid ?? "-"})`)}`,
      );
    }
    if (flags.pair) {
      console.log();
      return cmdPair([], flags);
    }
    console.log(
      `  Pair with ${c.cyan("pokerex pair")} or follow logs with ${c.cyan("pokerex logs -f")}`,
    );
    return;
  }

  const existing = await isRunning();
  if (existing) {
    console.log(
      `${c.yellow("●")} Pokerex is already running ${c.dim(`(PID ${existing.pid ?? "-"})`)} · ${c.cyan(existing.url)}`,
    );
    if (flags.pair) {
      console.log();
      return cmdPair([], flags);
    }
    console.log(`  To restart, run ${c.cyan("pokerex restart --foreground")}`);
    return;
  }

  const p = paths();
  const keytool = ensureKeytool();
  let { runtime, runtimeConfig } = buildRuntimeConfig(opts);
  const env = enrichedEnv({
    PANEFERRY_KEYTOOL: keytool,
    PANEFERRY_ROOT: COMPANION_ROOT,
    PANEFERRY_STATE: p.dir,
  });

  const interactive = !!(process.stdin.isTTY && process.stdout.isTTY);
  const shortcutLine = `${c.dim("Keys:")} ${c.cyan("p")} Pairing QR code  ${c.cyan("s")} status  ${c.cyan("r")} restart  ${c.cyan("q")} quit`;

  console.log(`${c.bold("Pokerex")} is starting…`);
  console.log(`  ${c.dim("Device name:")} ${runtime.name}`);
  console.log(`  ${c.dim("Listening at:")} ${c.cyan(runtime.url)}`);
  console.log(`  ${c.dim("Rex socket:")} ${runtime.rex}`);
  if (interactive) console.log(`  ${shortcutLine}`);
  console.log();

  let host = null;
  let menubarChild = null;
  let shuttingDown = false;
  let restarting = false;
  let activePrompt = null;
  const promptedHandles = new Set();

  function spawnHost() {
    const child = spawn(
      process.execPath,
      [join(COMPANION_ROOT, "host", "main.mjs"), runtimeConfig],
      {
        cwd: COMPANION_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        env,
      },
    );
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (!text) return;
      for (const line of text.split(/\r?\n/)) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.host && parsed.mac) {
            console.log(
              `${c.green("●")} Service ready · ${c.cyan(parsed.host)} ${c.dim(`(PID ${child.pid})`)}`,
            );
            continue;
          }
        } catch {}
        console.log(line);
      }
    });
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    writeFileSync(p.pidFile, String(child.pid) + "\n", { mode: 0o600 });
    return child;
  }

  host = spawnHost();
  if (opts.menubar) {
    const appBin = ensureMenubarApp();
    menubarChild = spawn(appBin, [], { stdio: "ignore", env });
  }

  for (let i = 0; i < 50; i++) {
    if (await isRunning()) break;
    await delay(100);
  }
  if (flags.pair) {
    await showInlineInvite().catch((e) => console.error(c.red(e.message)));
  }

  const restoreTTY = () => {
    if (interactive && process.stdin.isRaw) {
      try {
        process.stdin.setRawMode(false);
      } catch {}
    }
    if (interactive) process.stdin.pause();
  };

  const cleanup = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(pollTimer);
    restoreTTY();
    menubarChild?.kill("SIGTERM");
    host?.kill("SIGTERM");
    try {
      if (existsSync(p.pidFile)) unlinkSync(p.pidFile);
    } catch {}
  };

  const pollTimer = setInterval(async () => {
    if (shuttingDown || restarting || activePrompt) return;
    const st = await isRunning();
    if (!st?.pending?.length) return;
    const req = st.pending.find((item) => !promptedHandles.has(item.handle));
    if (!req) return;
    promptedHandles.add(req.handle);
    activePrompt = req;
    console.log();
    console.log(
      `${c.yellow("!")} ${c.bold(req.name || "iPhone")} requested pairing. Verification code: ${c.bold(c.cyan(req.code))}`,
    );
    if (interactive) {
      console.log(`  Check the code on your iPhone, then press ${c.green("y")} to approve or ${c.yellow("n")} to deny.`);
    } else {
      console.log(`  To approve, run ${c.cyan(`pokerex pair allow ${req.handle}`)}`);
    }
  }, 800);

  let busyKey = false;
  const onKey = async (buf) => {
    const ch = buf.toString("utf8");
    if (ch === "\x03") {
      console.log(`\n${c.dim("Stopping Pokerex…")}`);
      cleanup();
      return;
    }
    if (busyKey) return;
    if (activePrompt) {
      const lower = ch.toLowerCase();
      if (lower === "y" || ch === "\r" || ch === "\n") {
        busyKey = true;
        const req = activePrompt;
        activePrompt = null;
        try {
          await adminRequest("allow", req.handle);
          console.log(`  ${c.green("✓")} Pairing approved for ${c.bold(req.name || "iPhone")}.\n`);
        } catch (e) {
          console.log(`  ${c.red("×")} Pairing approval failed: ${e.message}\n`);
        } finally {
          busyKey = false;
        }
      } else if (lower === "n" || ch === "\x1b") {
        busyKey = true;
        const req = activePrompt;
        activePrompt = null;
        try {
          await adminRequest("deny", req.handle);
          console.log(`  ${c.yellow("×")} Pairing denied for ${c.bold(req.name || "iPhone")}.\n`);
        } catch (e) {
          console.log(`  ${c.red("×")} Operation failed: ${e.message}\n`);
        } finally {
          busyKey = false;
        }
      }
      return;
    }
    const lower = ch.toLowerCase();
    if (lower === "p") {
      busyKey = true;
      try {
        await showInlineInvite();
      } catch (e) {
        console.log(`${c.red("Error:")} ${e.message}`);
      } finally {
        busyKey = false;
      }
    } else if (lower === "s") {
      busyKey = true;
      try {
        console.log();
        printStatus(await isRunning());
        console.log();
      } finally {
        busyKey = false;
      }
    } else if (lower === "r") {
      busyKey = true;
      restarting = true;
      try {
        console.log(`\n${c.dim("Restarting Pokerex…")}`);
        const prev = host;
        const exited = new Promise((res) => prev.once("exit", res));
        prev.kill("SIGTERM");
        await Promise.race([exited, delay(2000)]);
        ({ runtime, runtimeConfig } = buildRuntimeConfig(opts));
        host = spawnHost();
        attachHostExit(host);
      } catch (e) {
        console.log(`${c.red("Restart failed:")} ${e.message}`);
      } finally {
        restarting = false;
        busyKey = false;
      }
    } else if (lower === "q") {
      console.log(`\n${c.dim("Stopping Pokerex…")}`);
      cleanup();
    } else if (lower === "h" || ch === "?") {
      console.log(`  ${shortcutLine}`);
    }
  };

  if (interactive) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", onKey);
  }

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  let resolveDone;
  const done = new Promise((r) => {
    resolveDone = r;
  });
  function attachHostExit(child) {
    child.on("exit", (exitCode, signal) => {
      if (restarting && child !== host) return;
      if (restarting) return;
      clearInterval(pollTimer);
      restoreTTY();
      menubarChild?.kill("SIGTERM");
      try {
        if (existsSync(p.pidFile)) unlinkSync(p.pidFile);
      } catch {}
      resolveDone(signal ? 0 : exitCode ?? 0);
    });
  }
  attachHostExit(host);

  const code = await done;
  if (interactive) process.stdin.removeListener("data", onKey);
  process.exitCode = code;
}

async function cmdStop() {
  const { stopped, pid } = await stopService();
  if (!stopped) {
    console.log(`${c.dim("●")} Pokerex is stopped`);
    return;
  }
  console.log(`${c.green("✓")} Pokerex stopped ${pid ? c.dim(`(PID ${pid})`) : ""}`);
}

async function cmdRestart(flags) {
  await stopService();
  await cmdStart(flags);
}

async function cmdPair(args, flags) {
  const sub = args[0];
  if (sub === "allow" || sub === "deny") {
    const st = await adminRequest("status");
    const pending = st.pending ?? [];
    if (!pending.length) {
      console.log(`${c.yellow("!")} No pending pairing requests`);
      return;
    }
    const handle = args[1] || (pending.length === 1 ? pending[0].handle : "");
    if (!handle) {
      console.error("Multiple requests are pending. Specify a handle:");
      for (const item of pending) {
        console.error(`  ${item.handle}  ${item.name}  (${item.code})`);
      }
      process.exitCode = 1;
      return;
    }
    const matched = pending.find((p) => p.handle === handle);
    await adminRequest(sub, handle);
    console.log(
      sub === "allow"
        ? `${c.green("✓")} Pairing approved for ${c.bold(matched?.name || "iPhone")}.`
        : `${c.yellow("✓")} Pairing denied for ${c.bold(matched?.name || "iPhone")}.`,
    );
    return;
  }

  let st = await isRunning();
  if (!st) {
    console.log(`${c.dim("Starting the companion service in the background…")}`);
    const started = await startDaemon();
    st = started.status;
  }
  const updated = await adminRequest("invite");
  const invite = updated.invite;
  if (!invite) throw Error("Could not create a pairing invitation");
  const inviteText = JSON.stringify(invite);

  if (flags.json) {
    console.log(JSON.stringify(invite, null, 2));
    return;
  }
  if (flags.copy) {
    copyToClipboard(inviteText);
  }
  console.log(`${c.bold("Pair your iPhone")}  ${c.dim(`· ${updated.name} · ${updated.url}`)}`);
  if (!flags["no-qr"]) {
    console.log();
    console.log(renderTerminalQR(inviteText));
    console.log();
  }
  console.log(
    `  On your iPhone, open ${c.bold("Pokerex")}, then tap Scan QR Code.`,
  );
  console.log(
    `  You can also select ${c.bold(updated.name)} under Nearby Macs. Verify the code, then press Enter here to approve.`,
  );
  if (flags.copy) {
    console.log(`  ${c.green("✓")} Pairing invitation copied to the clipboard`);
  }
  const expiresAt = new Date(invite.expires).toLocaleTimeString("en-US");
  console.log(
    `  ${c.dim(`Invitation expires at ${expiresAt}. Waiting for an iPhone request (Ctrl+C to quit)…`)}`,
  );

  if (!process.stdin.isTTY) return;

  const seen = new Set();
  let stopped = false;
  const onSig = () => {
    stopped = true;
  };
  process.once("SIGINT", onSig);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (!stopped) {
      const cur = await adminRequest("status").catch(() => null);
      if (!cur) break;
      for (const req of cur.pending ?? []) {
        if (seen.has(req.handle)) continue;
        seen.add(req.handle);
        console.log();
        console.log(
          `${c.yellow("!")} ${c.bold(req.name || "iPhone")} requested pairing. Verification code: ${c.bold(c.cyan(req.code))}`,
        );
        const answer = (
          await rl.question("  Verify the code on your iPhone. Approve pairing? [Y/n]: ")
        )
          .trim()
          .toLowerCase();
        const allow = answer === "" || answer === "y" || answer === "yes";
        await adminRequest(allow ? "allow" : "deny", req.handle);
        console.log(
          allow
            ? `  ${c.green("✓")} Pairing complete. Your iPhone will connect automatically.`
            : `  ${c.yellow("×")} Pairing request denied`,
        );
        if (allow) {
          stopped = true;
          break;
        }
      }
      if (!stopped) await delay(800);
    }
  } finally {
    process.removeListener("SIGINT", onSig);
    rl.close();
  }
}

async function cmdDevices(args, flags) {
  const sub = args[0] || "list";
  const st = await adminRequest("status");
  const devices = st.devices ?? [];
  if (sub === "list") {
    if (flags.json) {
      console.log(JSON.stringify(devices, null, 2));
      return;
    }
    if (!devices.length) {
      console.log(`No paired devices. Run ${c.cyan("pokerex pair")} to pair an iPhone.`);
      return;
    }
    console.log(c.bold(`Paired devices (${devices.length}):`));
    for (const d of devices) {
      console.log(`  • ${c.bold(d.name || "iPhone")}  ${c.dim(d.id)}`);
    }
    return;
  }
  if (sub === "revoke") {
    const target = args[1];
    if (!target) throw Error("Specify a device ID or name to revoke");
    const match = devices.find(
      (d) =>
        d.id === target ||
        d.id.startsWith(target) ||
        (d.name || "").toLowerCase() === target.toLowerCase(),
    );
    if (!match) throw Error(`No matching device: ${target}`);
    await adminRequest("revoke", match.id);
    console.log(`${c.green("✓")} Revoked device ${c.bold(match.name || "iPhone")} (${match.id.slice(0, 12)}…)`);
    return;
  }
  throw Error(`Unknown subcommand: pokerex devices ${sub}`);
}

async function cmdProjects(args) {
  const sub = args[0] || "list";
  const cfg = ensureConfig({ rex: "unix:///placeholder" });
  // Preserve real rex socket if already present
  if (cfg.rex === "unix:///placeholder") {
    try {
      cfg.rex = detectRexSocket();
    } catch {}
  }
  if (sub === "list") {
    if (!cfg.projects?.length) {
      console.log(c.dim("No project directories configured"));
      return;
    }
    console.log(c.bold(`Allowed project directories (${cfg.projects.length}):`));
    for (const dir of cfg.projects) console.log(`  • ${dir}`);
    return;
  }
  if (sub === "add") {
    const raw = args[1];
    if (!raw) throw Error("Specify a directory to add");
    const real = realpathSync(raw);
    if (!statSync(real).isDirectory()) throw Error(`Not a directory: ${real}`);
    cfg.projects = [...new Set([...(cfg.projects ?? []), real])];
    saveConfig(cfg);
    console.log(`${c.green("✓")} Added project directory: ${real}`);
    if (await isRunning()) {
      console.log(c.dim("  Run pokerex restart to apply the new directory."));
    }
    return;
  }
  if (sub === "remove" || sub === "rm") {
    const raw = args[1];
    if (!raw) throw Error("Specify a directory to remove");
    let target = raw;
    try {
      target = realpathSync(raw);
    } catch {}
    const before = cfg.projects?.length ?? 0;
    cfg.projects = (cfg.projects ?? []).filter((d) => d !== target && d !== raw);
    if (cfg.projects.length === before) throw Error(`Directory is not on the list: ${raw}`);
    saveConfig(cfg);
    console.log(`${c.green("✓")} Removed project directory: ${target}`);
    return;
  }
  throw Error(`Unknown subcommand: pokerex projects ${sub}`);
}

async function cmdRemote(args) {
  const sub = args[0] || "status";
  if (sub === "status") {
    const st = await adminRequest("status");
    console.log(
      `Remote relay: ${st.remote ? c.green("enabled") : "disabled"}${st.remoteURL ? ` (${st.remoteURL})` : ""}`,
    );
    return;
  }
  if (sub === "on" || sub === "off") {
    const st = await adminRequest("remote", sub);
    console.log(
      `${c.green("✓")} Remote relay ${st.remote ? "enabled" : "disabled"}`,
    );
    return;
  }
  if (sub === "set") {
    const file = args[1];
    if (!file) throw Error("Specify a relay configuration JSON file");
    const raw = readFileSync(file, "utf8");
    const st = await adminRequest("remote", raw);
    console.log(`${c.green("✓")} Updated and enabled remote relay: ${st.remoteURL}`);
    return;
  }
  throw Error(`Unknown subcommand: pokerex remote ${sub}`);
}

async function cmdLogs(flags) {
  const { logFile } = paths();
  if (!existsSync(logFile)) {
    console.log(c.dim(`No log file yet (${logFile})`));
    return;
  }
  const n = String(Number(flags.lines) || 60);
  const tailArgs = flags.foreground || flags.follow ? ["-n", n, "-f", logFile] : ["-n", n, logFile];
  const cp = spawn("/usr/bin/tail", tailArgs, { stdio: "inherit" });
  const code = await new Promise((resolvePromise) =>
    cp.on("exit", (exitCode) => resolvePromise(exitCode ?? 0)),
  );
  process.exitCode = code;
}

async function cmdService(args) {
  const sub = args[0] || "status";
  const p = paths();
  if (sub === "install") {
    await stopService().catch(() => {});
    const plist = installLaunchAgent();
    console.log(`${c.green("✓")} Installed and started the macOS LaunchAgent (${LAUNCH_AGENT_LABEL})`);
    console.log(`  ${c.dim("Configuration file:")} ${plist}`);
    await delay(1000);
    const st = await isRunning();
    if (st) console.log(`  ${c.dim("Address:")} ${c.cyan(st.url)}`);
    return;
  }
  if (sub === "uninstall") {
    uninstallLaunchAgent();
    await stopService().catch(() => {});
    console.log(`${c.green("✓")} Uninstalled the macOS LaunchAgent (${LAUNCH_AGENT_LABEL})`);
    return;
  }
  if (sub === "status") {
    const installed = existsSync(p.launchAgent);
    const loaded = launchAgentLoaded();
    console.log(`LaunchAgent: ${loaded ? c.green("running") : installed ? c.yellow("installed, but not loaded") : "not installed"}`);
    if (installed) console.log(`  ${c.dim("Path:")} ${p.launchAgent}`);
    return;
  }
  throw Error(`Unknown subcommand: pokerex service ${sub}`);
}

async function cmdDoctor() {
  const checks = [];
  const ok = (name, detail) => checks.push({ ok: true, name, detail });
  const bad = (name, detail) => checks.push({ ok: false, name, detail });

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 24) ok("Node.js", `v${process.versions.node}`);
  else bad("Node.js", `Found v${process.versions.node}; requires v24 or later`);

  try {
    const sock = detectRexSocket();
    ok("Mac Rex", sock);
  } catch (e) {
    bad("Mac Rex", e.message);
  }

  const ip = detectLanIP();
  if (ip) ok("LAN IP", ip);
  else bad("LAN IP", "No non-loopback IPv4 address. Check your network connection.");

  const keytool = join(COMPANION_ROOT, ".build", "mac", "keytool");
  if (existsSync(keytool)) ok("KeyTool", keytool);
  else ok("KeyTool", "Built and cached on first startup");

  const p = paths();
  ok("State directory", p.dir);

  const st = await isRunning();
  if (st) {
    ok(
      "Companion service",
      `Running · ${st.url} · PID ${st.pid ?? "-"} · paired devices: ${st.devices?.length ?? 0}`,
    );
  } else {
    bad("Companion service", "Stopped. Run pokerex start.");
  }

  let failed = false;
  for (const item of checks) {
    if (!item.ok) failed = true;
    const mark = item.ok ? c.green("✓") : c.red("✗");
    console.log(`${mark} ${c.bold(item.name.padEnd(10))} ${item.detail}`);
  }
  if (failed) process.exitCode = 1;
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.version) {
    console.log(`pokerex ${PKG.version}`);
    return;
  }
  const [cmd, ...rest] = positionals;
  if (!cmd || flags.help || cmd === "help") {
    printHelp();
    return;
  }
  if (cmd === "start" || cmd === "up") return cmdStart(flags);
  if (cmd === "stop" || cmd === "down") return cmdStop();
  if (cmd === "restart") return cmdRestart(flags);
  if (cmd === "status") return printStatus(await isRunning(), { asJson: !!flags.json });
  if (cmd === "pair") return cmdPair(rest, flags);
  if (cmd === "devices") return cmdDevices(rest, flags);
  if (cmd === "projects") return cmdProjects(rest);
  if (cmd === "remote") return cmdRemote(rest);
  if (cmd === "logs") return cmdLogs(flags);
  if (cmd === "service") return cmdService(rest);
  if (cmd === "doctor") return cmdDoctor();
  throw Error(`Unknown command: ${cmd}. Run pokerex --help for usage.`);
}

main().catch((e) => {
  console.error(`${c.red("Error:")} ${e?.message || e}`);
  process.exitCode = 1;
});
