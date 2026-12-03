import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { promisify } from "node:util";
import {
  dockDiff,
  dockFileRead,
  dockFiles,
  dockGitAction,
  dockPrStatus,
  dockStatus,
  handleDockRpc,
  resolveSafePath,
} from "../host/pane-dock.mjs";
import { handleRexLayoutRpc, slashCommandsFor } from "../host/rex-layout.mjs";

const exec = promisify(execFile);
const git = (cwd, ...args) => exec("git", args, { cwd, timeout: 15000, maxBuffer: 4 << 20 });
const definite = { definite: true };
const outside = { ...definite, message: "路径超出当前项目范围" };

before(() => {
  // A caller's GIT_DIR, index, hooks or signing settings must not reach a fixture.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("GIT_")) delete process.env[key];
  }
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "PaneFerry Test",
    GIT_AUTHOR_EMAIL: "dock@example.invalid",
    GIT_COMMITTER_NAME: "PaneFerry Test",
    GIT_COMMITTER_EMAIL: "dock@example.invalid",
  });
});

async function directory(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paneferry-dock-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function repo(t) {
  const root = await directory(t);
  await git(root, "init", "-q", "-b", "main");
  return root;
}

test("non-Git panes can browse their cwd and report empty Git status", async (t) => {
  const cwd = await directory(t);
  assert.deepEqual(await handleDockRpc("dockStatus", {}, cwd), {
    isGit: false,
    cwd,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicts: [],
  });
  assert.deepEqual(await handleDockRpc("dockFiles", {}, cwd), { cwd, relPath: "", entries: [] });
  await assert.rejects(handleDockRpc("unsupported", {}, cwd), definite);
  await assert.rejects(dockStatus(undefined), definite);
});

test("Git root, mixed staging and all three diff views preserve exact path names", async (t) => {
  const root = await repo(t);
  const cwd = join(root, "src");
  await mkdir(cwd);
  const path = "src/有 空格\t和换行\n.txt";
  await writeFile(join(root, path), "same\nold\n");
  await git(root, "add", ".");
  await git(root, "commit", "-qm", "base");
  await writeFile(join(root, path), "same\n-- staged\n");
  await dockGitAction(cwd, { action: "stage", path });
  await writeFile(join(root, path), "same\n++ worktree\n");
  const newFile = "-";
  await writeFile(join(root, newFile), "one\n\ntwo\n");
  const status = await dockStatus(cwd);
  assert.deepEqual(status, {
    isGit: true,
    cwd,
    root,
    branch: "main",
    ahead: 0,
    behind: 0,
    staged: [{ path, status: "M" }],
    unstaged: [{ path, status: "M" }],
    untracked: [{ path: newFile, status: "?" }],
    conflicts: [],
  });
  const staged = await handleDockRpc("dockDiff", { path, staged: true }, cwd);
  assert.deepEqual(
    [staged.path, staged.staged, staged.binary, staged.truncated],
    [path, true, false, false],
  );
  assert.deepEqual(
    staged.lines.filter((line) => line.kind === "add"),
    [{ kind: "add", text: "+-- staged" }],
  );
  const unstaged = await dockDiff(cwd, { path });
  for (const kind of ["ctx", "add", "del", "hunk", "meta"])
    assert.ok(unstaged.lines.some((line) => line.kind === kind));
  assert.ok(unstaged.lines.some((line) => line.kind === "add" && line.text === "+++ worktree"));
  assert.ok(unstaged.lines.some((line) => line.kind === "del" && line.text === "--- staged"));
  assert.equal(unstaged.staged, false);
  const preview = await dockDiff(cwd, { path: newFile });
  assert.deepEqual(
    preview.lines.filter((line) => line.kind === "add").map((line) => line.text),
    ["+one", "+", "+two"],
  );
  assert.deepEqual((await dockDiff(cwd, { path: newFile, staged: true })).lines, []);
  assert.deepEqual(
    (await dockFiles(cwd)).entries.map((entry) => entry.name),
    [path.slice(4)],
  );
});

test("diff previews classify binary content and cap both tracked and untracked changes", async (t) => {
  const cwd = await repo(t);
  await writeFile(join(cwd, "bin"), Buffer.from([0, 1, 2]));
  await writeFile(join(cwd, "long"), "change\n".repeat(2100));
  for (const staged of [false, true]) {
    if (staged) await dockGitAction(cwd, { action: "stageAll" });
    const diff = await dockDiff(cwd, { path: "long", staged });
    assert.equal(diff.truncated, true);
    assert.equal(diff.lines.length, 2000);
    assert.equal((await dockDiff(cwd, { path: "bin", staged })).binary, true);
  }
});

test("a diff larger than the subprocess buffer still returns the first 2000 lines", async (t) => {
  const cwd = await repo(t);
  const text = "x".repeat(700);
  await writeFile(join(cwd, "large"), (text + "\n").repeat(6800));
  const diff = await dockDiff(cwd, { path: "large" });
  assert.equal(diff.lines.length, 2000);
  assert.deepEqual(diff.lines.at(-1), { kind: "add", text: "+" + text });
  assert.equal(diff.truncated, true);
});

test("stage, unstage and commit work before HEAD exists, including literal pathspecs", async (t) => {
  const cwd = await repo(t);
  const path = ":(glob)*";
  const action = (name, args = {}) =>
    handleDockRpc("dockGitAction", { action: name, ...args }, cwd);
  await writeFile(join(cwd, path), "first\n");
  await writeFile(join(cwd, "other"), "second\n");
  await action("stage", { path });
  assert.deepEqual((await dockStatus(cwd)).staged, [{ path, status: "A" }]);
  await action("unstage", { path });
  assert.equal((await dockStatus(cwd)).untracked.length, 2);
  await action("stageAll");
  await action("unstageAll");
  assert.deepEqual((await dockStatus(cwd)).staged, []);
  await assert.rejects(action("commit", { message: " \t " }), definite);
  await action("stageAll");
  const message = "-a literal $(echo hello)";
  await action("commit", { message });
  assert.equal((await git(cwd, "log", "-1", "--format=%s")).stdout.trimEnd(), message);
  assert.deepEqual((await dockStatus(cwd)).staged, []);
  await assert.rejects(action("clean"), definite);
});

test("discard restores the index version or deletes exactly one untracked file", async (t) => {
  const cwd = await repo(t);
  const file = join(cwd, "tracked");
  await writeFile(file, "committed");
  await git(cwd, "add", ".");
  await git(cwd, "commit", "-qm", "base");
  await writeFile(file, "staged");
  await dockGitAction(cwd, { action: "stage", path: "tracked" });
  await writeFile(file, "unstaged");
  await dockGitAction(cwd, { action: "discard", path: "tracked" });
  assert.equal(await readFile(file, "utf8"), "staged");
  await dockGitAction(cwd, { action: "unstage", path: "tracked" });
  await rm(file);
  assert.ok((await dockDiff(cwd, { path: "tracked" })).lines.some((line) => line.kind === "del"));
  await dockGitAction(cwd, { action: "discard", path: "tracked" });
  assert.equal(await readFile(file, "utf8"), "committed");
  await symlink("tracked", join(cwd, "link"));
  await dockGitAction(cwd, { action: "discard", path: "link" });
  assert.equal(await readFile(file, "utf8"), "committed");
  assert.deepEqual((await dockStatus(cwd)).untracked, []);
  await writeFile(join(cwd, "fresh"), "delete me");
  await dockGitAction(cwd, { action: "discard", path: "fresh" });
  await assert.rejects(readFile(join(cwd, "fresh")), { code: "ENOENT" });
  await writeFile(join(cwd, ".gitignore"), "ignored\n");
  await writeFile(join(cwd, "ignored"), "keep me");
  await assert.rejects(dockGitAction(cwd, { action: "discard", path: "ignored" }));
  assert.equal(await readFile(join(cwd, "ignored"), "utf8"), "keep me");
  await assert.rejects(dockGitAction(cwd, { action: "discard", path: "." }), definite);
});

test("porcelain v2 rename and unmerged records keep their path and status", async (t) => {
  const cwd = await repo(t);
  await writeFile(join(cwd, "old name"), "base\n");
  await git(cwd, "add", ".");
  await git(cwd, "commit", "-qm", "base");
  await rename(join(cwd, "old name"), join(cwd, "new name"));
  await dockGitAction(cwd, { action: "stageAll" });
  assert.deepEqual((await dockStatus(cwd)).staged, [
    { path: "new name", oldPath: "old name", status: "R" },
  ]);
  await git(cwd, "commit", "-qm", "rename");
  await git(cwd, "switch", "-qc", "topic");
  await writeFile(join(cwd, "new name"), "topic\n");
  await git(cwd, "commit", "-qam", "topic");
  await git(cwd, "switch", "-q", "main");
  await writeFile(join(cwd, "new name"), "main\n");
  await git(cwd, "commit", "-qam", "main");
  await assert.rejects(git(cwd, "merge", "topic"), { code: 1 });
  assert.deepEqual((await dockStatus(cwd)).conflicts, [{ path: "new name", status: "UU" }]);
});

test("push, fetch, pull and tracking counts use a local bare remote", async (t) => {
  const cwd = await repo(t);
  const remote = await directory(t);
  const peer = await directory(t);
  await git(remote, "init", "--bare", "-q", "-b", "main");
  await git(cwd, "remote", "add", "origin", remote);
  await git(cwd, "commit", "--allow-empty", "-qm", "base");
  await git(cwd, "push", "-qu", "origin", "main");
  await git(cwd, "config", "status.aheadBehind", "false");
  await git(peer, "clone", "-q", remote, ".");
  await git(cwd, "commit", "--allow-empty", "-qm", "outgoing");
  assert.equal((await dockStatus(cwd)).ahead, 1);
  await dockGitAction(cwd, { action: "push" });
  await git(peer, "pull", "--ff-only");
  await git(peer, "commit", "--allow-empty", "-qm", "incoming");
  await git(peer, "push", "-q");
  await dockGitAction(cwd, { action: "fetch" });
  assert.equal((await dockStatus(cwd)).behind, 1);
  await dockGitAction(cwd, { action: "pull" });
  assert.equal((await dockStatus(cwd)).behind, 0);
  assert.equal(
    (await git(cwd, "rev-parse", "HEAD")).stdout,
    (await git(peer, "rev-parse", "HEAD")).stdout,
  );
});

test("file browser sorts directories first, filters hidden items and limits entries", async (t) => {
  const cwd = await repo(t);
  await mkdir(join(cwd, "z-dir"));
  await mkdir(join(cwd, "a-dir"));
  await mkdir(join(cwd, "node_modules"));
  await writeFile(join(cwd, "a.txt"), "abc");
  await writeFile(join(cwd, ".config"), "cfg");
  await writeFile(join(cwd, "a-dir", "inner"), "inside");
  assert.deepEqual((await dockFiles(cwd)).entries, [
    { name: "a-dir", path: "a-dir", kind: "dir", size: 0 },
    { name: "z-dir", path: "z-dir", kind: "dir", size: 0 },
    { name: "a.txt", path: "a.txt", kind: "file", size: 3 },
  ]);
  assert.deepEqual(
    (await dockFiles(cwd, { showHidden: true })).entries.map((item) => item.name),
    ["a-dir", "z-dir", ".config", "a.txt"],
  );
  assert.deepEqual(await dockFiles(cwd, { relPath: "a-dir" }), {
    cwd,
    relPath: "a-dir",
    entries: [{ name: "inner", path: "a-dir/inner", kind: "file", size: 6 }],
  });
  for (let i = 0; i < 301; i++) await writeFile(join(cwd, "file-" + i), "");
  assert.equal((await dockFiles(cwd)).entries.length, 300);
});

test("file reads handle text, exact byte limit, partial UTF-8 and NUL in the first 4 KiB", async (t) => {
  const cwd = await directory(t);
  const path = join(cwd, "preview");
  const read = () => handleDockRpc("dockFileRead", { relPath: "preview" }, cwd);
  await writeFile(path, "中文\n");
  assert.deepEqual(await read(), { binary: false, truncated: false, content: "中文\n" });
  await writeFile(path, "x".repeat(256 * 1024));
  assert.equal((await read()).truncated, false);
  const prefix = "x".repeat(256 * 1024 - 1);
  await writeFile(path, prefix + "中");
  assert.deepEqual(await read(), { binary: false, truncated: true, content: prefix });
  await writeFile(path, "x".repeat(4095) + "\0x");
  assert.deepEqual(await read(), { binary: true, truncated: false, content: "" });
  await assert.rejects(dockFileRead(cwd, { relPath: "." }), definite);
});

test("every path RPC rejects traversal, sibling prefixes, dangling links and symlinked parents", async (t) => {
  const base = await directory(t);
  const cwd = join(base, "project");
  const sibling = join(base, "project-other");
  await mkdir(cwd);
  await mkdir(sibling);
  await git(cwd, "init", "-q", "-b", "main");
  await writeFile(join(sibling, "secret"), "untouched");
  await symlink(sibling, join(cwd, "out"));
  await symlink(join(sibling, "secret"), join(cwd, "external-file"));
  await symlink(join(sibling, "missing"), join(cwd, "dangling"));
  for (const path of [
    "../etc/passwd",
    "../project-other/secret",
    join(sibling, "secret"),
    "out/secret",
    "out/missing",
    "dangling",
    "external-file",
  ]) {
    await assert.rejects(resolveSafePath(cwd, path), outside);
    await assert.rejects(dockFileRead(cwd, { relPath: path }), outside);
    await assert.rejects(dockFiles(cwd, { relPath: path }), outside);
    await assert.rejects(dockDiff(cwd, { path }), outside);
    for (const action of ["stage", "unstage", "discard"])
      await assert.rejects(dockGitAction(cwd, { action, path }), outside);
  }
  assert.equal(await readFile(join(sibling, "secret"), "utf8"), "untouched");
  assert.deepEqual((await dockFiles(cwd)).entries, []);
  await writeFile(join(cwd, "inside"), "ok");
  await symlink("inside", join(cwd, "safe"));
  assert.equal((await dockFileRead(cwd, { relPath: "safe" })).content, "ok");
  assert.equal(await resolveSafePath(cwd, "missing/removed"), join(cwd, "missing/removed"));
});

test("PR status handles missing gh, absent PRs and mixed check runs and status contexts", async (t) => {
  const cwd = await directory(t);
  const originalPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = originalPath;
  });
  process.env.PATH = cwd;
  assert.deepEqual(await dockPrStatus(cwd), { available: false });
  const fields = "number,title,url,state,isDraft,statusCheckRollup,headRefName,baseRefName";
  const gh = join(cwd, "gh");
  await writeFile(
    gh,
    [
      "#!" + process.execPath,
      'const fs = require("node:fs");',
      "const expected = " + JSON.stringify(["pr", "view", "--json", fields]) + ";",
      "if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expected)) process.exit(2);",
      'const response = JSON.parse(fs.readFileSync("response", "utf8"));',
      "if (response.error) { console.error(response.error); process.exit(1); }",
      "console.log(JSON.stringify(response));",
    ].join("\n"),
  );
  await chmod(gh, 0o700);
  const response = (value) => writeFile(join(cwd, "response"), JSON.stringify(value));
  await response({ error: 'no pull requests found for branch "main"' });
  assert.deepEqual(await dockPrStatus(cwd), { available: false });
  const pr = {
    number: 4,
    title: "Work",
    url: "https://example.invalid/pull/4",
    state: "OPEN",
    isDraft: false,
    headRefName: "feature",
    baseRefName: "main",
  };
  for (const [checks, statusCheckRollup] of [
    ["none", []],
    ["success", [{ status: "COMPLETED", conclusion: "NEUTRAL" }, { state: "SUCCESS" }]],
    ["pending", [{ state: "SUCCESS" }, { status: "IN_PROGRESS", conclusion: "" }]],
    ["failure", [{ state: "PENDING" }, { status: "COMPLETED", conclusion: "TIMED_OUT" }]],
    ["failure", [{ state: "ERROR" }, { status: "QUEUED" }]],
  ]) {
    await response({ ...pr, statusCheckRollup });
    assert.deepEqual(await handleDockRpc("dockPrStatus", {}, cwd), {
      available: true,
      ...pr,
      checks,
    });
  }
  await response({ error: "network error" });
  await assert.rejects(dockPrStatus(cwd), /network error/);
});

function mockRex(clients = []) {
  const calls = [];
  return {
    calls,
    async json(...argv) {
      calls.push(["json", ...argv]);
      return argv[0] === "client" ? { clients } : { window_id: "w1", block_ids: ["b2"] };
    },
    async raw(...argv) {
      calls.push(["raw", ...argv]);
    },
  };
}

const session = "session:one";
const block = "block:one";
const cwd = "/Users/test/Project With Spaces";

test("Mac focus picks a connected app attached to the session and gives a friendly offline error", async () => {
  const app = { info: { kind: "app", platform: "macos" }, connection_state: "connected" };
  const otherClients = [
    { ...app, client_id: "ios", info: { kind: "app", platform: "ios" } },
    { ...app, client_id: "cli", info: { kind: "cli", platform: "macos" } },
    { ...app, client_id: "closed", connection_state: "disconnected" },
  ];
  const rex = mockRex([
    ...otherClients,
    { ...app, client_id: "mac-other" },
    { ...app, client_id: "mac-here", session_ids: [session] },
  ]);
  assert.deepEqual(await handleRexLayoutRpc("rexFocusMac", { session }, rex), {
    ok: true,
    clientId: "mac-here",
  });
  assert.deepEqual(rex.calls, [
    ["json", "client", "ls", "--json"],
    ["raw", "-C", "mac-here", "do", "session.select", "session_id=" + session],
  ]);
  const offline = mockRex(otherClients);
  await assert.rejects(handleRexLayoutRpc("rexFocusMac", { session }, offline), {
    ...definite,
    message: /Mac.*客户端/,
  });
  assert.deepEqual(offline.calls, [["json", "client", "ls", "--json"]]);
});

test("window, right/below split and zoom use the exact Rex argv and return results", async () => {
  const rex = mockRex();
  const label = "开发 工作区";
  const args = { session, block, label, cwd };
  const result = { window_id: "w1", block_ids: ["b2"] };
  assert.deepEqual(await handleRexLayoutRpc("rexNewWindow", args, rex), result);
  await handleRexLayoutRpc("rexNewWindow", { ...args, command: ["codex"] }, rex);
  await handleRexLayoutRpc("rexNewWindow", { session, cwd }, rex);
  await handleRexLayoutRpc("rexNewWindow", { session, cwd, label: "", command: "agy" }, rex);
  for (const direction of ["right", "below"])
    assert.deepEqual(
      await handleRexLayoutRpc("rexSplitPane", { session, block, cwd, direction }, rex),
      result,
    );
  await handleRexLayoutRpc("rexSplitPane", { ...args, direction: "below", command: "claude" }, rex);
  for (const on of [true, false])
    assert.deepEqual(await handleRexLayoutRpc("rexZoomPane", { ...args, on }, rex), {
      ok: true,
      on,
    });
  assert.deepEqual(rex.calls, [
    ["json", "window", "new", label, "-s", session, "-c", cwd, "--json"],
    [
      "json",
      "window",
      "new",
      label,
      "-s",
      session,
      "-c",
      cwd,
      "--json",
      "--shell=none",
      "--",
      "codex",
    ],
    ["json", "window", "new", "shell", "-s", session, "-c", cwd, "--json"],
    ["json", "window", "new", "agy", "-s", session, "-c", cwd, "--json", "--shell=none", "--", "agy"],
    ["json", "split", "-s", session, "-b", block, "--split=right", "-c", cwd, "--json"],
    ["json", "split", "-s", session, "-b", block, "--split=below", "-c", cwd, "--json"],
    [
      "json", "split", "-s", session, "-b", block, "--split=below", "-c", cwd, "--json",
      "--label", label, "--shell=none", "--", "claude",
    ],
    ["raw", "zoom", "-s", session, block, "--on"],
    ["raw", "zoom", "-s", session, block, "--off"],
  ]);
});

test("adding the first pane creates a window and names its initial block", async () => {
  const rex = mockRex();
  const args = { session, cwd, direction: "right", label: "First pane" };
  const result = { window_id: "w1", block_ids: ["b2"] };
  await assert.rejects(handleRexLayoutRpc("rexSplitPane", args, rex), definite);
  assert.deepEqual(await handleRexLayoutRpc("rexSplitPane", args, rex, true), result);
  assert.deepEqual(rex.calls, [
    ["json", "window", "new", "shell", "-s", session, "-c", cwd, "--json"],
    ["raw", "block", "rename", "-s", session, "b2", "First pane"],
  ]);
  rex.raw = async () => { throw new Error("rename failed"); };
  assert.deepEqual(await handleRexLayoutRpc("rexSplitPane", args, rex, true), {
    ...result,
    labelError: "rename failed",
  });
});

test("closing session, window, and pane issues guarded rex kill/close commands", async () => {
  const rex = mockRex();
  assert.deepEqual(
    await handleRexLayoutRpc("rexClosePane", { session, block }, rex),
    { ok: true, session, block },
  );
  assert.deepEqual(
    await handleRexLayoutRpc("rexCloseWindow", { session, window: "window:w1" }, rex),
    { ok: true, session, window: "window:w1" },
  );
  assert.deepEqual(
    await handleRexLayoutRpc("rexCloseSession", { session }, rex),
    { ok: true, session },
  );
  assert.deepEqual(rex.calls, [
    ["raw", "block", "close", "-s", session, "--", block],
    ["raw", "window", "close", "-s", session, "--", "window:w1"],
    ["raw", "session", "kill", "--", session],
  ]);
});

test("slash menus are agent-specific and a plain terminal has an empty menu", async () => {
  const rex = mockRex();
  for (const [agent, sample] of [
    ["Claude Code", "/clear"],
    ["Codex", "/review"],
    ["agy", "/context"],
  ]) {
    const commands = slashCommandsFor(agent);
    assert.ok(commands.some((c) => c.name === sample));
    assert.ok(commands.every((c) => c.name.startsWith("/") && c.description));
    assert.deepEqual(await handleRexLayoutRpc("rexSlashCommands", { agent }, rex), { commands });
  }
  assert.deepEqual(await handleRexLayoutRpc("rexSlashCommands", {}, rex), { commands: [] });
  assert.deepEqual(slashCommandsFor("terminal"), []);
  assert.deepEqual(rex.calls, []);
});

test("invalid Rex parameters are rejected before issuing a command", async () => {
  const rex = mockRex();
  for (const [kind, extra] of [
    ["rexFocusMac", { session: "--help" }],
    ["rexFocusMac", { session: undefined }],
    ["rexNewWindow", { cwd: "" }],
    ["rexNewWindow", { label: "--server" }],
    ["rexNewWindow", { command: "codex; whoami" }],
    ["rexNewWindow", { command: [] }],
    ["rexNewWindow", { command: ["sh", "-c", "echo"] }],
    ["rexNewWindow", { command: ["codex", "--version"] }],
    ["rexSplitPane", { direction: "left" }],
    ["rexSplitPane", { direction: "right", label: "--server" }],
    ["rexSplitPane", { direction: "right", label: "two\nlines" }],
    ["rexSplitPane", { direction: "right", command: ["codex", "--version"] }],
    ["rexSplitPane", { block: "-s", direction: "right" }],
    ["rexSplitPane", { cwd: "../project", direction: "below" }],
    ["rexZoomPane", { on: "false" }],
    ["rexZoomPane", { block: "", on: false }],
    ["rexCloseSession", { session: "--all" }],
    ["rexCloseWindow", { window: "" }],
    ["rexCloseWindow", { window: "--all" }],
    ["rexClosePane", { block: "" }],
    ["rexClosePane", { block: "--all" }],
    ["unknown", {}],
  ]) {
    await assert.rejects(
      handleRexLayoutRpc(kind, { session, block, cwd, ...extra }, rex),
      definite,
    );
  }
  assert.deepEqual(rex.calls, []);
});
