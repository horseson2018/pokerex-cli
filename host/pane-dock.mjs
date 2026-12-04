import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { inspectImageBuffer } from "./media.mjs";

const exec = promisify(execFile);
const MAX_LINES = 2000;
const MAX_BYTES = 256 * 1024;
const fail = (message) => Object.assign(Error(message), { definite: true });
const outside = () => fail("路径超出当前项目范围");

function absoluteCwd(cwd) {
  if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0"))
    throw fail("缺少有效的窗格工作目录");
  return cwd;
}

function within(root, target) {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

async function linkInfo(target) {
  try {
    return await lstat(target);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

// Git may report a deleted file, including one whose parent no longer exists.
// Resolve each existing ancestor; a dangling symlink is never a missing file.
export async function resolveSafePath(rootDir, relPath) {
  if (typeof relPath !== "string" || isAbsolute(relPath) || relPath.includes("\0")) throw outside();
  const parts = relPath.split(sep);
  const root = await realpath(absoluteCwd(rootDir));
  if (parts.includes("..") || !within(root, resolve(root, relPath))) throw outside();
  let target = root;
  for (const part of parts) {
    if (!part || part === ".") continue;
    target = join(target, part);
    try {
      target = await realpath(target);
    } catch (error) {
      if (error.code === "ELOOP") throw outside();
      if (error.code !== "ENOENT") throw error;
      const entry = await linkInfo(target);
      if (entry) throw outside();
    }
    if (!within(root, target)) throw outside();
  }
  return target;
}

async function run(bin, args, cwd) {
  const { stdout } = await exec(bin, args, {
    cwd: absoluteCwd(cwd),
    timeout: 15000,
    killSignal: "SIGKILL",
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
  });
  return stdout;
}

const git = (cwd, ...args) => run("git", ["--literal-pathspecs", ...args], cwd);

async function gitRoot(cwd) {
  return (await git(cwd, "rev-parse", "--show-toplevel")).replace(/\n$/, "");
}

export async function dockStatus(cwd) {
  const result = { isGit: false, cwd, staged: [], unstaged: [], untracked: [], conflicts: [] };
  let root;
  try {
    root = await gitRoot(cwd);
  } catch (error) {
    if (/not a git repository|must be run in a work tree/i.test(error.stderr)) return result;
    throw error;
  }
  Object.assign(result, { isGit: true, root, branch: "", ahead: 0, behind: 0 });
  const records = (
    await git(root, "status", "--porcelain=v2", "--branch", "--ahead-behind", "-uall", "-z")
  ).split("\0");
  for (let i = 0; i < records.length; i++) {
    const row = records[i];
    if (row.startsWith("# branch.head ")) result.branch = row.slice(14);
    else if (row.startsWith("# branch.ab ")) {
      const [, ahead, behind] = /^# branch\.ab \+(\d+) -(\d+)$/.exec(row);
      result.ahead = Number(ahead);
      result.behind = Number(behind);
    } else if (row.startsWith("? ")) {
      result.untracked.push({ path: row.slice(2), status: "?" });
    } else if (/^[12u] /.test(row)) {
      // Each record type has a fixed number of metadata fields before the path.
      const fieldCount = { 1: 8, 2: 9, u: 10 }[row[0]];
      let start = 0;
      for (let field = 0; field < fieldCount; field++) start = row.indexOf(" ", start) + 1;
      const file = { path: row.slice(start) };
      if (row[0] === "2") file.oldPath = records[++i];
      if (row[0] === "u") result.conflicts.push({ ...file, status: row.slice(2, 4) });
      else {
        if (row[2] !== ".") result.staged.push({ ...file, status: row[2] });
        if (row[3] !== ".") result.unstaged.push({ ...file, status: row[3] });
      }
    }
  }
  return result;
}

async function gitFile(root, path) {
  const target = await resolveSafePath(root, path);
  if (!path || target === root) throw fail("请选择单个文件");
  const entry = await linkInfo(resolve(root, path));
  if (entry && !entry.isFile() && !entry.isSymbolicLink()) throw fail("请选择单个文件");
  // Keep the Git name (including the final symlink) for index operations.
  return relative(root, resolve(root, path));
}

async function isUntracked(root, path) {
  const files = await git(root, "ls-files", "--others", "--exclude-standard", "-z", "--", path);
  return files === path + "\0";
}

export async function dockDiff(cwd, { path, staged = false }) {
  if (typeof staged !== "boolean") throw fail("暂存区参数无效");
  const root = await gitRoot(cwd);
  const file = await gitFile(root, path);
  const untracked = !staged && (await isUntracked(root, file));
  const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
  if (staged) args.push("--cached");
  // In --no-index mode a bare "-" names stdin even after the option terminator.
  if (untracked) args.push("--no-index", "--", "/dev/null", "./" + file);
  else args.push("--", file);
  let patch,
    truncated = false;
  try {
    patch = await git(root, ...args);
  } catch (error) {
    if (untracked && error.code === 1 && !error.stderr) patch = error.stdout;
    else if (
      error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
      error.message.startsWith("stdout")
    ) {
      patch = error.stdout;
      truncated = true;
    } else throw error;
  }
  const rows = patch ? patch.replace(/\n$/, "").split("\n", MAX_LINES + 1) : [];
  let inHunk = false,
    binary = false;
  const lines = rows.slice(0, MAX_LINES).map((text) => {
    let kind = "meta";
    if (text.startsWith("@@")) {
      inHunk = true;
      kind = "hunk";
    } else if (inHunk) {
      kind = { "+": "add", "-": "del", " ": "ctx" }[text[0]] ?? "meta";
    } else if (text.startsWith("Binary files ") || text === "GIT binary patch") binary = true;
    return { kind, text };
  });
  return { path, staged, binary, truncated: truncated || rows.length > MAX_LINES, lines };
}

export async function dockGitAction(cwd, { action, path, message }) {
  const root = await gitRoot(cwd);
  switch (action) {
    case "stage":
      await git(root, "add", "--", await gitFile(root, path));
      break;
    case "unstage":
      await git(root, "reset", "-q", "--", await gitFile(root, path));
      break;
    case "stageAll":
      await git(root, "add", "-A", "--", ".");
      break;
    case "unstageAll":
      await git(root, "reset", "-q", "--", ".");
      break;
    case "discard": {
      const file = await gitFile(root, path);
      if (await isUntracked(root, file)) {
        await resolveSafePath(root, file);
        const parent = await resolveSafePath(root, dirname(file));
        await unlink(join(parent, basename(file)));
      } else {
        await git(root, "restore", "--worktree", "--", file);
      }
      break;
    }
    case "pull":
    case "push":
    case "fetch":
      await git(root, action);
      break;
    case "commit":
      if (typeof message !== "string" || !message.trim() || message.includes("\0"))
        throw fail("提交说明不能为空或含有空字符");
      await git(root, "commit", "-m", message);
      break;
    default:
      throw fail("不支持的 Git 操作");
  }
  return { ok: true };
}

export async function dockFiles(cwd, { relPath = "", showHidden = false } = {}) {
  if (typeof showHidden !== "boolean") throw fail("隐藏文件参数无效");
  const dir = await resolveSafePath(cwd, relPath);
  const items = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const { name } = entry;
    if (name === ".git" || name === "node_modules" || (!showHidden && name.startsWith(".")))
      continue;
    const path = join(relPath, name);
    let info = entry;
    if (entry.isSymbolicLink()) {
      try {
        info = await stat(await resolveSafePath(cwd, path));
      } catch (error) {
        if (error.definite || error.code === "ENOENT") continue;
        throw error;
      }
    }
    if (info.isDirectory() || info.isFile())
      items.push({ name, path, kind: info.isDirectory() ? "dir" : "file" });
  }
  items.sort((a, b) =>
    a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1,
  );
  const entries = [];
  for (const item of items.slice(0, 300)) {
    let size = 0;
    if (item.kind === "file") {
      const info = await stat(await resolveSafePath(cwd, item.path), { throwIfNoEntry: false });
      if (!info?.isFile()) continue;
      size = info.size;
    }
    entries.push({ ...item, size });
  }
  return { cwd, relPath, entries };
}

export async function dockFileRead(cwd, { relPath }) {
  const target = await resolveSafePath(cwd, relPath);
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw fail("请选择普通文本文件");
    // Verify the opened inode before reading if an ancestor was replaced during open.
    const current = await stat(await resolveSafePath(cwd, relPath));
    if (info.dev !== current.dev || info.ino !== current.ino) throw outside();
    const buffer = Buffer.allocUnsafe(MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (buffer.subarray(0, Math.min(length, 4096)).includes(0)) {
      const imageInfo = inspectImageBuffer(buffer.subarray(0, length));
      if (imageInfo) {
        return {
          binary: true,
          truncated: false,
          content: "",
          _imagePath: target,
          _imageName: basename(target),
        };
      }
      return { binary: true, truncated: false, content: "" };
    }
    const truncated = length > MAX_BYTES;
    const content = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      buffer.subarray(0, Math.min(length, MAX_BYTES)),
      { stream: truncated },
    );
    return { binary: false, truncated, content };
  } finally {
    await file.close();
  }
}

function summarizeChecks(checks) {
  if (!checks?.length) return "none";
  let result = "success";
  for (const check of checks) {
    const state = check.conclusion || check.state || check.status;
    if (
      [
        "ERROR",
        "FAILURE",
        "CANCELLED",
        "TIMED_OUT",
        "ACTION_REQUIRED",
        "STALE",
        "STARTUP_FAILURE",
      ].includes(state)
    )
      return "failure";
    if (!["SUCCESS", "SKIPPED", "NEUTRAL"].includes(state)) result = "pending";
  }
  return result;
}

export async function dockPrStatus(cwd) {
  const fields = "number,title,url,state,isDraft,statusCheckRollup,headRefName,baseRefName";
  let json;
  try {
    json = await run("gh", ["pr", "view", "--json", fields], cwd);
  } catch (error) {
    if (
      error.code === "ENOENT" ||
      /no pull requests? found|could not find pull request|not a git repository|no git remotes|not on any branch|gh auth login/i.test(
        error.stderr,
      )
    )
      return { available: false };
    throw error;
  }
  const { statusCheckRollup, ...pr } = JSON.parse(json);
  return { available: true, ...pr, checks: summarizeChecks(statusCheckRollup) };
}

export async function handleDockRpc(kind, args, cwd) {
  switch (kind) {
    case "dockStatus":
      return dockStatus(cwd);
    case "dockDiff":
      return dockDiff(cwd, args);
    case "dockGitAction":
      return dockGitAction(cwd, args);
    case "dockFiles":
      return dockFiles(cwd, args);
    case "dockFileRead":
      return dockFileRead(cwd, args);
    case "dockPrStatus":
      return dockPrStatus(cwd);
    default:
      throw fail("未知工作坞操作");
  }
}
