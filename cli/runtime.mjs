import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname, networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

export const COMPANION_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
);
export const BUILD_DIR = join(COMPANION_ROOT, ".build", "mac");
export const LAUNCH_AGENT_LABEL = "app.paneferry.pokerex";

export function stateDir() {
  return (
    process.env.POKEREX_STATE ??
    process.env.PANEFERRY_STATE ??
    join(homedir(), "Library", "Application Support", "PaneFerry")
  );
}

export function paths(dir = stateDir()) {
  return {
    dir,
    config: join(dir, "host.json"),
    runtimeConfig: join(dir, "runtime.json"),
    adminSock: join(dir, "admin.sock"),
    pidFile: join(dir, "pokerex.pid"),
    logFile: join(dir, "pokerex.log"),
    launchAgent: join(
      homedir(),
      "Library",
      "LaunchAgents",
      `${LAUNCH_AGENT_LABEL}.plist`,
    ),
  };
}

export function enrichedEnv(extra = {}) {
  const rexDir = join(
    homedir(),
    "Library",
    "Application Support",
    "com.superlogical.rex",
    "RexServer",
    "Versions",
    "Current",
    "Rex Server.app",
    "Contents",
    "MacOS",
  );
  const parts = [
    dirname(process.execPath),
    process.env.PATH ?? "",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    rexDir,
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].filter(Boolean);
  const env = { ...process.env, PATH: [...new Set(parts.join(":").split(":"))].join(":"), ...extra };
  delete env.REX_BLOCK;
  delete env.REX_SERVER;
  return env;
}

export function computerName() {
  try {
    const name = execFileSync("/usr/sbin/scutil", ["--get", "ComputerName"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (name) return name;
  } catch {}
  return hostname();
}

export function detectLanIP() {
  try {
    const ports = execFileSync("/usr/sbin/networksetup", ["-listallhardwareports"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const match = /Hardware Port: (?:Wi-Fi|AirPort)\nDevice: (\S+)/.exec(ports);
    if (match?.[1]) {
      const ip = execFileSync("/usr/sbin/ipconfig", ["getifaddr", match[1]], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (ip) return ip;
    }
  } catch {}
  const ifaces = networkInterfaces();
  for (const preferred of ["en0", "en1"]) {
    const hit = (ifaces[preferred] ?? []).find(
      (a) => a.family === "IPv4" && !a.internal,
    );
    if (hit?.address) return hit.address;
  }
  for (const list of Object.values(ifaces)) {
    const hit = (list ?? []).find((a) => a.family === "IPv4" && !a.internal);
    if (hit?.address) return hit.address;
  }
  return "";
}

export function detectRexSocket() {
  const supplied = process.env.POKEREX_REX ?? process.env.PANEFERRY_REX;
  if (supplied) return supplied;
  const raw = execFileSync(
    "rex",
    ["--autostart=false", "api", "call", "server.status", "{}"],
    {
      encoding: "utf8",
      env: enrichedEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const status = JSON.parse(raw);
  const endpoint = status.listeners?.find(
    (l) => l.transport === "unix",
  )?.endpoint;
  if (
    !endpoint?.startsWith("unix:///") ||
    !statSync(fileURLToPath(endpoint.replace(/^unix:/, "file:"))).isSocket()
  ) {
    throw Error("No local Rex socket found. Open Rex on this Mac.");
  }
  return endpoint;
}

export function ensureKeytool() {
  mkdirSync(BUILD_DIR, { recursive: true });
  const src = join(COMPANION_ROOT, "mac", "KeyTool.swift");
  const bin = join(BUILD_DIR, "keytool");
  const stale =
    !existsSync(bin) || statSync(src).mtimeMs > statSync(bin).mtimeMs;
  if (stale) {
    execFileSync("swiftc", ["-parse-as-library", src, "-o", bin], {
      stdio: "inherit",
    });
  }
  return bin;
}

export function ensureMenubarApp() {
  mkdirSync(BUILD_DIR, { recursive: true });
  const src = join(COMPANION_ROOT, "mac", "Companion.swift");
  const appBundle = join(BUILD_DIR, "PaneFerryMac.app");
  const appBin = join(appBundle, "Contents", "MacOS", "PaneFerryMac");
  const stale =
    !existsSync(appBin) || statSync(src).mtimeMs > statSync(appBin).mtimeMs;
  if (stale) {
    const compiled = join(BUILD_DIR, "PaneFerryMac");
    execFileSync("swiftc", ["-parse-as-library", src, "-o", compiled], {
      stdio: "inherit",
    });
    const macosDir = join(appBundle, "Contents", "MacOS");
    mkdirSync(macosDir, { recursive: true });
    writeFileSync(appBin, readFileSync(compiled), { mode: 0o755 });
    writeFileSync(
      join(appBundle, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>app.paneferry.companion</string>
<key>CFBundleName</key><string>Pokerex</string>
<key>CFBundleExecutable</key><string>PaneFerryMac</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSUIElement</key><true/>
</dict></plist>
`,
    );
    execFileSync("codesign", ["--force", "--sign", "-", appBundle], {
      stdio: "ignore",
    });
  }
  return appBin;
}

export function loadConfig(dir = stateDir()) {
  const { config } = paths(dir);
  if (!existsSync(config)) return null;
  return JSON.parse(readFileSync(config, "utf8"));
}

export function saveConfig(cfg, dir = stateDir()) {
  const { config } = paths(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(config, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  return config;
}

export function ensureConfig(options = {}, dir = stateDir()) {
  const existing = loadConfig(dir);
  const rex = options.rex || existing?.rex || detectRexSocket();
  const projects = existing?.projects?.length
    ? existing.projects
    : [realpathSync(homedir())];
  const cfg = {
    name: options.name || existing?.name || computerName(),
    state: dir,
    bind: existing?.bind || "0.0.0.0",
    port: Number(options.port || existing?.port || 48443),
    bonjour: existing?.bonjour !== false,
    rex,
    projects,
  };
  if (!existing || options.save) saveConfig(cfg, dir);
  return cfg;
}

export function buildRuntimeConfig(options = {}, dir = stateDir()) {
  const base = ensureConfig(options, dir);
  const ip = options.bind || detectLanIP();
  if (!ip) {
    throw Error("No LAN address found. Connect to Wi-Fi or specify an address with --bind.");
  }
  const port = Number(options.port || base.port || 48443);
  const name = options.name || computerName();
  const runtime = {
    ...base,
    state: dir,
    bind: ip,
    port,
    url: `https://${ip}:${port}`,
    name,
    rex: options.rex || detectRexSocket(),
  };
  const { runtimeConfig } = paths(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(runtimeConfig, JSON.stringify(runtime, null, 2) + "\n", {
    mode: 0o600,
  });
  return { runtime, runtimeConfig };
}

export function adminRequest(action = "status", value = "", dir = stateDir()) {
  const { adminSock } = paths(dir);
  return new Promise((resolvePromise, reject) => {
    const req = http.request(
      {
        socketPath: adminSock,
        path: "/",
        method: "POST",
        headers: { "content-type": "application/json" },
        timeout: 3000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = JSON.parse(raw || "{}");
            if (res.statusCode >= 400) {
              const message = typeof parsed.error === "string" ? parsed.error : "";
              const fallback = {
                allow: "The pairing request is no longer available",
                deny: "The pairing request is no longer available",
                remote: "Check the relay configuration and certificate path",
              }[action] ?? "Admin request failed";
              reject(Error(message && !/\p{Script=Han}/u.test(message)
                ? message
                : `${fallback} (HTTP ${res.statusCode})`));
            } else resolvePromise(parsed);
          } catch {
            reject(Error("The admin service returned invalid JSON"));
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(Error("Admin request timed out"));
    });
    req.on("error", (error) => reject(
      error.code === "ENOENT" || error.code === "ECONNREFUSED"
        ? Error("The Pokerex companion service is stopped")
        : error,
    ));
    req.end(JSON.stringify({ action, value }));
  });
}

export async function isRunning(dir = stateDir()) {
  try {
    return await adminRequest("status", "", dir);
  } catch {
    return null;
  }
}

export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function stopService(dir = stateDir()) {
  const p = paths(dir);
  const current = await isRunning(dir);
  const pidFromStatus = current?.pid;
  let pidFromFile = 0;
  if (existsSync(p.pidFile)) {
    pidFromFile = Number(readFileSync(p.pidFile, "utf8").trim()) || 0;
  }
  const pid = pidFromStatus || pidFromFile;
  if (!current && !processAlive(pid)) {
    try {
      if (existsSync(p.pidFile)) unlinkSync(p.pidFile);
    } catch {}
    return { stopped: false, pid: 0 };
  }
  try {
    await adminRequest("shutdown", "", dir);
  } catch {
    if (processAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
  }
  for (let i = 0; i < 40; i++) {
    const alive = (await isRunning(dir)) || processAlive(pid);
    if (!alive) break;
    await delay(100);
  }
  if (processAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  for (const file of [p.pidFile, p.adminSock]) {
    try {
      if (existsSync(file)) unlinkSync(file);
    } catch {}
  }
  return { stopped: true, pid };
}

export async function startDaemon(options = {}, dir = stateDir()) {
  const existing = await isRunning(dir);
  if (existing) return { alreadyRunning: true, status: existing };
  const p = paths(dir);
  const keytool = ensureKeytool();
  const { runtimeConfig } = buildRuntimeConfig(options, dir);
  const logFd = openSync(p.logFile, "a", 0o600);
  const child = spawn(
    process.execPath,
    [join(COMPANION_ROOT, "host", "main.mjs"), runtimeConfig],
    {
      cwd: COMPANION_ROOT,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: enrichedEnv({
        PANEFERRY_KEYTOOL: keytool,
        PANEFERRY_ROOT: COMPANION_ROOT,
        PANEFERRY_STATE: dir,
      }),
    },
  );
  child.unref();
  writeFileSync(p.pidFile, String(child.pid) + "\n", { mode: 0o600 });
  for (let i = 0; i < 60; i++) {
    const st = await isRunning(dir);
    if (st) {
      if (options.menubar) {
        const appBin = ensureMenubarApp();
        const ui = spawn(appBin, [], {
          detached: true,
          stdio: "ignore",
          env: enrichedEnv({
            PANEFERRY_ROOT: COMPANION_ROOT,
            PANEFERRY_STATE: dir,
          }),
        });
        ui.unref();
      }
      return { alreadyRunning: false, status: st };
    }
    if (!processAlive(child.pid)) {
      throw Error(`Service failed to start. See the log: ${p.logFile}`);
    }
    await delay(100);
  }
  throw Error(`Timed out waiting for the service. See the log: ${p.logFile}`);
}

export function launchAgentPlist(dir = stateDir()) {
  const p = paths(dir);
  const keytool = ensureKeytool();
  const cli = join(COMPANION_ROOT, "bin", "pokerex.mjs");
  const env = enrichedEnv({
    PANEFERRY_KEYTOOL: keytool,
    PANEFERRY_ROOT: COMPANION_ROOT,
    PANEFERRY_STATE: dir,
  });
  const xmlEsc = (s) =>
    String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEsc(process.execPath)}</string>
    <string>${xmlEsc(cli)}</string>
    <string>start</string>
    <string>--foreground</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEsc(env.PATH)}</string>
    <key>PANEFERRY_STATE</key>
    <string>${xmlEsc(dir)}</string>
    <key>PANEFERRY_KEYTOOL</key>
    <string>${xmlEsc(keytool)}</string>
    <key>PANEFERRY_ROOT</key>
    <string>${xmlEsc(COMPANION_ROOT)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEsc(p.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEsc(p.logFile)}</string>
</dict>
</plist>
`;
}

export function installLaunchAgent(dir = stateDir()) {
  const p = paths(dir);
  mkdirSync(dirname(p.launchAgent), { recursive: true });
  writeFileSync(p.launchAgent, launchAgentPlist(dir), { mode: 0o644 });
  const domain = `gui/${process.getuid()}`;
  try {
    execFileSync("launchctl", ["bootout", domain, p.launchAgent], {
      stdio: "ignore",
    });
  } catch {}
  execFileSync("launchctl", ["bootstrap", domain, p.launchAgent], {
    stdio: "inherit",
  });
  return p.launchAgent;
}

export function uninstallLaunchAgent(dir = stateDir()) {
  const p = paths(dir);
  const domain = `gui/${process.getuid()}`;
  try {
    execFileSync("launchctl", ["bootout", domain, p.launchAgent], {
      stdio: "ignore",
    });
  } catch {}
  if (existsSync(p.launchAgent)) unlinkSync(p.launchAgent);
  return p.launchAgent;
}

export function launchAgentLoaded() {
  try {
    const out = execFileSync(
      "launchctl",
      ["print", `gui/${process.getuid()}/${LAUNCH_AGENT_LABEL}`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return out.includes(LAUNCH_AGENT_LABEL);
  } catch {
    return false;
  }
}
