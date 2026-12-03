import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const folders = process.argv.slice(2).map((p) => realpathSync(p));
if (!folders.length || folders.some((p) => !statSync(p).isDirectory()))
  throw Error("请传入一个或多个允许手机新建会话的项目目录");
const env = { ...process.env };
delete env.REX_BLOCK;
delete env.REX_SERVER;
const supplied = process.env.PANEFERRY_REX;
const server =
  supplied ??
  JSON.parse(
    execFileSync(
      "rex",
      ["--autostart=false", "api", "call", "server.status", "{}"],
      { encoding: "utf8", env },
    ),
  ).listeners.find((l) => l.transport === "unix")?.endpoint;
if (
  !server?.startsWith("unix:///") ||
  !statSync(fileURLToPath(server.replace(/^unix:/, "file:"))).isSocket()
)
  throw Error("请通过 PANEFERRY_REX 指定本机 Rex Unix socket");
const state =
  process.env.PANEFERRY_STATE ??
  join(homedir(), "Library", "Application Support", "PaneFerry");
mkdirSync(state, { recursive: true, mode: 0o700 });
const path = join(state, "host.json");
if (!existsSync(path))
  writeFileSync(
    path,
    JSON.stringify(
      {
        name: hostname(),
        state,
        bind: "0.0.0.0",
        port: 48443,
        bonjour: true,
        rex: server,
        projects: folders,
      },
      null,
      2,
    ),
    { mode: 0o600, flag: "wx" },
  );
console.log(path);
