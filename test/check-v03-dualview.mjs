// Host contracts. All Rex I/O in this suite uses a fixture, never a user's pane.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { agentName, ManualAgents } from "../host/manual-agents.mjs";
import { PaneHub, parseScreenPrompt } from "../host/pane-hub.mjs";
import {
  ptyAnswer,
  ptyInterrupt,
  ptySend,
} from "../host/pty-chat.mjs";
import { Rex, resolvePaneName, resolveTabName } from "../host/rex.mjs";
import { hexHash } from "../host/security.mjs";
import {
  disposeTerminal,
  renderFrame,
  renderFrameCached,
} from "../host/vt.mjs";

const target = { session: "s1", block: "b1" };
const screenOf = (...lines) => ({ lines: lines.map((text) => [{ text }]) });

test("VT hits by content, reuses linear memory on edits and replaces it on resize/dispose", (t) => {
  const key = randomUUID();
  t.after(() => disposeTerminal(key));
  const text = "\x1b[31m中\x1b[0m abc";
  const expected = renderFrame(text, 20, 6);
  const fresh = renderFrame("next", 20, 6);
  const Instance = t.mock.method(WebAssembly, "Instance");
  const first = renderFrameCached(key, text, 20, 6);
  assert.deepEqual(first, expected);
  assert.strictEqual(renderFrameCached(key, text, 20, 6), first);
  renderFrameCached(key, "\x1b[?1049h\x1b[7mOLD\x1b]0;unterminated", 20, 6);
  for (let i = 0; i < 40; i++) renderFrameCached(key, "line " + i, 20, 6);
  assert.deepEqual(renderFrameCached(key, "next", 20, 6), fresh);
  assert.equal(Instance.mock.callCount(), 1);
  assert.equal(renderFrameCached(key, "next", 14, 3).lines.length, 3);
  assert.equal(Instance.mock.callCount(), 2);
  disposeTerminal(key);
  renderFrameCached(key, "next", 14, 3);
  assert.equal(Instance.mock.callCount(), 3);
  assert.throws(() => renderFrameCached(key, "", 0, 3), /无效终端尺寸/);
});

test("VT pool evicts the least recently used pane after 16 entries", (t) => {
  const keys = Array.from({ length: 17 }, () => randomUUID());
  t.after(() => keys.forEach(disposeTerminal));
  const render = (key) => renderFrameCached(key, "frame", 8, 2);
  const frames = keys.slice(0, 16).map(render);
  assert.strictEqual(render(keys[0]), frames[0]);
  render(keys[16]);
  assert.strictEqual(render(keys[0]), frames[0]);
  assert.notStrictEqual(render(keys[1]), frames[1]);
});

test("Rex.screen keeps its legacy frame and cursor visibility on cache hits", async (t) => {
  const rex = new Rex("unix:///fixture");
  t.after(() => disposeTerminal(target.block));
  let visible = false;
  rex.call = async (dest, method) => {
    assert.deepEqual(dest, target);
    if (method === "size") return { columns: 20, rows: 4 };
    if (method === "modes")
      return { modes: [{ name: "cursor_visible", set: visible }] };
    if (method === "format") return { id: 10, content: "字符", total: 10 };
    assert.equal(method, "blob_read");
    return { data: "REST" };
  };
  const first = await rex.screen(target);
  assert.deepEqual(first, {
    ...renderFrame("字符REST", 20, 4),
    cursorVisible: false,
  });
  visible = true;
  const second = await rex.screen(target);
  first.lines[0][0].text = "caller edit";
  assert.deepEqual(second.lines, renderFrame("字符REST", 20, 4).lines);
  assert.equal(second.cursorVisible, true);
  assert.equal(second.altScreen, undefined);
});

test("Rex.screen marks alternate-screen TUIs (lazygit, yazi) with altScreen: true", async (t) => {
  const rex = new Rex("unix:///fixture");
  t.after(() => disposeTerminal("alt-tui"));
  rex.call = async (_dest, method) => {
    if (method === "size") return { columns: 80, rows: 24 };
    if (method === "modes")
      return {
        screen: "alternate",
        modes: [
          { name: "cursor_visible", set: false },
          { name: "alt_screen_save_cursor_clear_enter", number: 1049, set: true },
        ],
      };
    return { content: "╭─Status─╮\r\n│  main  │\r\n╰────────╯", eof: true };
  };
  const frame = await rex.screen({ session: "s1", block: "alt-tui" });
  assert.equal(frame.altScreen, true);
  assert.equal(frame.cursorVisible, false);
});

test("resolvePaneName syncs live Rex terminal titles and preserves custom block labels", () => {
  assert.equal(
    resolvePaneName({ label: "Developer", title: "明确开发任务 | PaneFerryRN", foreground: "codex" }),
    "Developer",
  );
  assert.equal(
    resolvePaneName({ label: "shell", title: "Yazi: tapal", foreground: "yazi" }),
    "Yazi: tapal",
  );
  assert.equal(
    resolvePaneName({ label: "shell", title: "lazygit", foreground: "lazygit" }),
    "lazygit",
  );
  assert.equal(
    resolvePaneName({ label: "shell", title: "", foreground: "agy" }),
    "agy",
  );
  assert.equal(
    resolvePaneName({
      label: "shell",
      title: "dev@MacBook:~/workspace/my-project",
      foreground: "zsh",
      project: "my-project",
    }),
    "my-project",
  );
  assert.equal(
    resolvePaneName({ label: "shell", title: "", foreground: "zsh", project: "PaneFerryRN" }),
    "PaneFerryRN",
  );
  assert.equal(
    resolvePaneName({ label: "shell", title: "", foreground: "", project: "" }),
    "shell",
  );
});

test("resolveTabName replaces auto-generated Window hex labels with focused or first panel name", () => {
  assert.equal(
    resolveTabName("dev-agy", [{ name: "agy", focused: true }]),
    "dev-agy",
  );
  assert.equal(
    resolveTabName("Window 787f61eb", [
      { name: "Companion", focused: false },
      { name: "agy", focused: true },
      { name: "Developer", focused: false },
    ]),
    "agy",
  );
  assert.equal(
    resolveTabName("Window 1c13bf9f", [
      { name: "Yazi: Developer", focused: false },
      { name: "lazygit", focused: false },
    ]),
    "Yazi: Developer",
  );
  assert.equal(resolveTabName("", []), "标签页");
});

test("Rex.capture takes the tail of the scoped --trim capture", async () => {
  const rex = new Rex("unix:///fixture");
  rex.raw = async (...args) => {
    assert.deepEqual(args, ["capture", "-s", "s1", "-b", "b1", "--trim"]);
    return "old\nprevious\nlast\n";
  };
  assert.equal(await rex.capture(target, 2), "previous\nlast");
});

test("Claude numbered options bind to the frame and Codex uses its advertised shortcuts", () => {
  const frame = screenOf(
    "Run command: npm test",
    "Allow this command?",
    "❯ 1. Yes",
    "  2. Yes, allow all",
    "  3. No",
    "Esc to cancel",
  );
  const prompt = parseScreenPrompt(frame, "frame-a");
  assert.deepEqual(prompt.options, [
    { label: "Yes", key: "1", primary: true },
    { label: "Yes, allow all", key: "2" },
    { label: "No", key: "3" },
  ]);
  assert.equal(prompt.kind, undefined);
  assert.match(prompt.summary, /npm test/);
  assert.equal(prompt.frameID, "frame-a");
  assert.deepEqual(parseScreenPrompt(frame, "frame-a"), prompt);
  assert.notEqual(parseScreenPrompt(frame, "frame-b").id, prompt.id);
  const codex = screenOf(
    "Would you like to run this command?",
    "$ npm test",
    "› 1. Yes, proceed (y)",
    "  2. Yes, and don't ask again (p)",
    "  3. No, and tell Codex what to do differently (esc)",
    "Press enter to confirm or esc to cancel",
  );
  assert.deepEqual(
    parseScreenPrompt(codex, "id").options.map((o) => o.key),
    ["y", "p", "escape"],
  );
});

test("generic terminal confirmations, arrow menus, ordinary output and stale menus", () => {
  const parse = (...lines) => parseScreenPrompt(screenOf(...lines), "x");
  assert.deepEqual(
    parse("Continue? [Y/n]").options.map((o) => o.key),
    ["y", "n"],
  );
  assert.deepEqual(
    parse("Proceed (y/n):").options.map((o) => o.key),
    ["y", "n"],
  );
  assert.equal(parse("Continue? [Y/n]").kind, "yesNo");
  assert.equal(parse("Proceed (y/n):").kind, "yesNo");
  const literal = parse("Proceed (y/n):", "Yes", "No");
  assert.equal(literal.kind, undefined);
  assert.deepEqual(literal.options, parse("Proceed (y/n):").options);
  assert.deepEqual(parse("Approve the change?", "❯ Allow", "Deny").options, [
    { label: "Allow", key: "enter", primary: true },
    { label: "Deny", key: "down", text: "\x1b[B\r" },
  ]);
  assert.equal(
    parse("Last decision: No", "Allow warnings in builds", "done"),
    null,
  );
  assert.equal(parse("1. No errors", "2. No warnings"), null);
  assert.equal(parse("Allow?", "1. Yes", "2. No", "command finished"), null);
  assert.equal(
    parse("Continue? (y/n)", ...Array(18).fill("ordinary output")),
    null,
  );
});

function archives() {
  const manual = new ManualAgents(new Map(), "");
  const rows = Array.from({ length: 10 }, (_, i) => ({
    id: randomUUID(),
    updated: i,
  }));
  const items = new Map(rows.map(({ id }) => [id, []]));
  const reads = [];
  manual.choices = async () => rows;
  manual.page = async (_m, id, cursor, limit) => {
    assert.equal(cursor, null);
    assert.equal(limit, 5);
    reads.push(id);
    return { turns: [{ items: items.get(id) }] };
  };
  return { manual, rows, items, reads };
}

test("screen association requires unique recent user/assistant text, ignoring UI and tool output", async () => {
  const { manual, rows, items, reads } = archives();
  const m = { agent: "Codex" };
  const screen =
    "❯ 验证并发订阅的通知顺序\n│ ───── │\n› Ask Codex to do anything\n$ build-fixture\nabc";
  const match = {
    type: "userMessage",
    text: "请验证并发订阅的通知顺序，再回复。",
  };
  items.set(rows[9].id, [match]);
  items.set(rows[0].id, [match]); // outside the most recent eight
  items.set(rows[8].id, [
    { ...match, type: "commandExecution" },
    { type: "agentMessage", text: "Ask Codex to do anything" },
  ]);
  const result = await manual.autoAssociateByScreen(m, screen);
  assert.equal(result.matched, true);
  assert.equal(result.id, rows[9].id);
  assert.equal(result.confidence, "screen");
  assert.equal(result.peers, manual.peers(rows, result.id));
  assert.match(result.token, /^[a-f\d-]{36}$/);
  assert.deepEqual(
    reads,
    rows
      .slice(2)
      .reverse()
      .map((r) => r.id),
  );
  items.set(rows[7].id, [{ ...match, type: "历史索引 · Agent" }]);
  const miss = { matched: false, candidatesCount: 8 };
  assert.deepEqual(await manual.autoAssociateByScreen(m, screen), miss);
  assert.deepEqual(
    await manual.autoAssociateByScreen(
      m,
      "? for shortcuts\n$ build-fixture\n───────\nshort",
    ),
    miss,
  );
  manual.page = async () => {
    throw Error("source unavailable");
  };
  assert.deepEqual(await manual.autoAssociateByScreen(m, screen), miss);
});

test("existing association and legacy actions survive unrelated peers or temporary read errors", async () => {
  const store = new Map(),
    manual = new ManualAgents(store, "");
  const m = { agent: "Codex", pid: 42, birth: 1 };
  const binding = () => manual.binding(m, "s", "b", "i", "stamp");
  const { run } = binding();
  const id = randomUUID(),
    token = randomUUID();
  const choice = { id, token, peers: manual.peers([], id) };
  const key = "association:" + run;
  store.set(key, choice);
  manual.choices = async () => [{ id }, { id: randomUUID() }];
  await manual.checkChoice(m, run);
  assert.equal(binding().association, "chosen");
  assert.equal(binding().thread, id);
  assert.equal(binding().ptyWritable, true);
  assert.deepEqual(binding().actions, {
    send: false,
    steer: false,
    interrupt: false,
    answer: false,
  });
  manual.choices = async () => {
    throw Error();
  };
  await manual.checkChoice(m, run);
  assert.equal(store.get(key), choice);
  manual.choices = async () => [];
  await manual.checkChoice(m, run);
  assert.equal(binding().association, "none");
});

function reader(hub) {
  const state = {
    chat: { turns: [] },
    frame: screenOf("old frame"),
    status: { mode: "history" },
  };
  const args = {
    ...target,
    stamp: "stamp",
    run: "run",
    thread: "thread",
    waitMs: 0,
  };
  const request = {
    deviceId: "device",
    args,
    getChat: () => state.chat,
    getScreen: () => state.frame,
    getStatus: () => state.status,
  };
  const sync = (overrides = {}) =>
    hub.sync({ ...request, args: { ...args, ...overrides } });
  return { state, sync, request };
}
const cursors = ({ chatVersion, screenHash }) => ({ chatVersion, screenHash });

test("PaneHub returns only changed views, status transitions and prompt removal", async () => {
  const hub = new PaneHub();
  const { sync, state } = reader(hub);
  state.frame = screenOf("Allow this? (y/n)");
  const initial = await sync();
  assert.equal(initial.unchanged, false);
  assert.deepEqual(initial.chat, state.chat);
  assert.equal(initial.screenHash, hexHash(JSON.stringify(state.frame)));
  assert.equal(initial.screenPrompt.frameID, initial.screen.frameID);
  assert.equal(initial.screenPrompt.kind, "yesNo");
  state.status = { mode: "live", actions: { send: true } };
  const status = await sync(cursors(initial));
  assert.equal(status.unchanged, false);
  assert.equal(status.mode, "live");
  assert.equal(status.screen, undefined);
  state.chat = { turns: ["next"] };
  const chat = await sync(cursors(status));
  assert.deepEqual(chat.chat, state.chat);
  assert.equal(chat.screen, undefined);
  state.frame = screenOf("done");
  const screen = await sync(cursors(chat));
  assert.equal(screen.screenPrompt, null);
  assert.equal(screen.chat, undefined);
  assert.deepEqual(screen.screen.lines, state.frame.lines);
});

test("PaneHub notify wakes all readers of the block and preserves events during a read", async () => {
  let event,
    stopped = false;
  const hub = new PaneHub({
    watchEvents(cb) {
      event = cb;
      return {
        stop() {
          stopped = true;
        },
      };
    },
  });
  const { state, sync, request } = reader(hub);
  const same = cursors(await sync());
  const waiting = { ...same, waitMs: 4000 };
  let release;
  const pending = hub.sync({
    ...request,
    args: { ...request.args, ...waiting },
    getChat: async () => {
      const snapshot = state.chat;
      if (!release)
        await new Promise((done) => {
          release = done;
        });
      return snapshot;
    },
  });
  const peer = sync(waiting);
  await delay(10);
  state.chat = { turns: ["next"] };
  event({ type: "block_updated", block_id: "different" });
  const start = performance.now();
  hub.notify(target.block);
  release();
  for (const result of await Promise.all([pending, peer])) {
    assert.deepEqual(result.chat, state.chat);
    assert.equal(result.unchanged, false);
  }
  assert.ok(performance.now() - start < 1500);
  const next = cursors(await sync());
  const final = sync({ ...next, waitMs: 4000 });
  state.frame = screenOf("wake from rex");
  event({ type: "session_changed", session_id: target.session });
  assert.equal((await final).screen.lines[0][0].text, "wake from rex");
  hub.stop();
  assert.equal(stopped, true);
});

test("PaneHub times out without change, with a final sample for PTYs lacking events", async () => {
  const hub = new PaneHub();
  const { sync, state } = reader(hub);
  const same = cursors(await sync());
  const start = performance.now();
  const timeout = await sync({ ...same, waitMs: 30 });
  assert.ok(performance.now() - start >= 29);
  assert.deepEqual(timeout, {
    unchanged: true,
    ...same,
    stamp: "stamp",
    run: "run",
    thread: "thread",
  });
  const pending = sync({ ...same, waitMs: 30 });
  state.frame = screenOf("silent update");
  assert.equal((await pending).screen.lines[0][0].text, "silent update");
});

test("PTY sends and steers exactly once, enforces text bounds and interrupts by agent", async () => {
  const writes = [],
    rex = {
      async sendBracketed(dest, text) {
        writes.push([dest, text]);
      },
      async input(dest, data) {
        writes.push([dest, data]);
      },
    };
  for (const text of ["  keep spacing  ", "one\ntwo", "a".repeat(32000)]) {
    assert.deepEqual(await ptySend({ rex, target, text, mode: "steer" }), {
      sent: true,
    });
    assert.deepEqual(writes.pop(), [target, text]);
  }
  for (const text of [
    "",
    "\n  ",
    null,
    "a".repeat(32001),
    "bad\x1b[201~paste",
  ]) {
    await assert.rejects(ptySend({ rex, target, text }), { definite: true });
  }
  for (const agent of ["Claude Code", "Codex", "agy", "shell"]) {
    await ptyInterrupt({ rex, target, agent });
    assert.deepEqual(writes.pop(), [
      target,
      { key: agent === "shell" ? "ctrl+c" : "escape" },
    ]);
  }
  assert.deepEqual(writes, []);
});

test("PTY answer rechecks the v0.2 hash and never sends an extra Enter or stale input", async () => {
  let frame = screenOf("Allow this? (y/n)");
  const rex = {
    screen: async () => frame,
    input: async (dest, data) => calls.push([dest, data]),
  };
  const calls = [];
  const expectedFrameID = hexHash(JSON.stringify(frame));
  const answer = (option) =>
    ptyAnswer({ rex, target, expectedFrameID, ...option });
  for (const [option, sent] of [
    [{ key: "escape" }, { key: "escape" }],
    [{ key: "2" }, { text: "2" }],
    [{ text: "y" }, { text: "y" }],
  ]) {
    await answer(option);
    assert.deepEqual(calls.pop(), [target, sent]);
  }
  frame = { ...frame, cursorVisible: true };
  await assert.rejects(answer({ key: "enter" }), {
    definite: true,
    message: "原终端画面已变化，请核对后重试",
  });
  assert.equal(calls.length, 0);
});

test("large scrollback and complex VT frames match isolated rendering across edits", (t) => {
  const key = randomUUID();
  t.after(() => disposeTerminal(key));
  const history = "\x1b[34m中文 terminal\x1b[0m\r\n".repeat(7000);
  const rows = [
    history + "before",
    history + "after",
    history.replace("中文", "new first line") + "different history",
    "\x1b[?1049h\x1b[?2026h🧑‍🚀",
    "e\u0301\t简短",
    "\x1b]4;1;rgb:ab/cd/ef\x07\x1b(0\x1bPunfinished",
    "\x1b[31mB\tC\x1b[0m",
  ];
  for (const text of rows)
    assert.deepEqual(
      renderFrameCached(key, text, 35, 7),
      renderFrame(text, 35, 7),
    );
});

test(
  "Rex writes exact paste bytes before delayed Enter; event watch parses lines, reconnects and stops",
  { timeout: 5000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pf-rex-fixture-"));
    const log = join(dir, "calls.jsonl");
    const originalPath = process.env.PATH;
    t.after(async () => {
      process.env.PATH = originalPath;
      await rm(dir, { recursive: true, force: true });
    });
    const stub = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const log = ${JSON.stringify(log)};
const record = (input) => fs.appendFileSync(log, JSON.stringify({args,input,at:Date.now()}) + "\\n");
if (args.includes("events")) {
  record("");
  process.stdout.write('broken\\n{"block_id":');
  setTimeout(() => process.stdout.write('"b1"}\\n'), 5);
} else {
  record(fs.readFileSync(0, "utf8"));
}
`;
    await writeFile(join(dir, "rex"), stub, { mode: 0o700 });
    process.env.PATH = dir + delimiter + originalPath;
    const rex = new Rex("unix:///fixture");
    await rex.sendBracketed(target, " --single ");
    await rex.sendBracketed(target, "one\ntwo\n");
    const calls = async () =>
      (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s));
    const writes = await calls();
    assert.deepEqual(
      writes.map(({ args }) => args[3]),
      ["send", "send-key", "send", "send-key"],
    );
    assert.deepEqual(
      writes.map(({ input }) => input),
      [" --single ", "", "\x1b[200~one\ntwo\n\x1b[201~", ""],
    );
    for (const index of [0, 2]) {
      assert.deepEqual(writes[index + 1].args, [
        "--autostart=false",
        "-S",
        rex.server,
        "send-key",
        "-s",
        "s1",
        "-b",
        "b1",
        "enter",
      ]);
      assert.ok(writes[index + 1].at - writes[index].at >= 180);
    }
    const events = [];
    const reconnected = Promise.withResolvers();
    const watcher = rex.watchEvents((event) => {
      events.push(event);
      if (events.length === 2) {
        watcher.stop();
        reconnected.resolve();
      }
    });
    t.after(() => watcher.stop());
    await reconnected.promise;
    await delay(350);
    assert.deepEqual(events, [{ block_id: "b1" }, { block_id: "b1" }]);
    const watched = (await calls()).slice(4);
    assert.equal(watched.length, 2);
    assert.ok(watched[1].at - watched[0].at >= 250);
  },
);

test("Codex peer churn retains a confirmed pane, while its own /new retires only the old target", async () => {
  const store = new Map();
  const manual = new ManualAgents(store, "");
  const rex = new Rex("unix:///fixture");
  rex.json = async () => ({
    foreground: {
      path: "/bin/codex",
      pid: process.pid,
      cwd: "/fixture",
      user_id: process.getuid(),
    },
  });
  let visible = "Original pane conversation";
  rex.screen = async () => screenOf("› " + visible);
  const { foreground } = await rex.call(target, "process");
  // check-manual.py exercises the actual foreground PID lookup. Keep this
  // fixture independent of macOS ps permissions.
  const m = {
    agent: "Codex",
    pid: foreground.pid,
    birth: 1,
    cwd: foreground.cwd,
  };
  manual.targets.set(m, { read: Rex.foregroundScreenReader(foreground) });
  const rows = [{ id: randomUUID(), updated: 1 }];
  const selected = rows[0].id;
  const bind = () =>
    manual.binding(m, target.session, target.block, "instance", "stamp");
  const { run } = bind();
  const key = "association:" + run;
  manual.choices = async (_m, exact) =>
    rows.filter((row) => !exact || row.id === exact);
  manual.page = async (_m, id) => ({
    turns: [
      {
        items: [
          {
            type: "userMessage",
            text:
              id === selected
                ? "Original pane conversation"
                : "Newly started conversation",
          },
        ],
      },
    ],
  });
  store.set(key, await manual.associate(m, bind(), selected));
  rows.push({ id: randomUUID(), updated: 2 });
  await manual.checkChoice(m, run);
  assert.equal(bind().thread, selected);
  assert.equal(bind().run, run);
  visible = "Newly started conversation";
  rows[1].updated++;
  await manual.checkChoice(m, run);
  assert.equal(bind().thread, "");
  assert.notEqual(bind().run, run);
  assert.equal(store.get(key).id, selected);
});

test("PaneHub caps the wait timer at 5000 ms", async (t) => {
  const { sync } = reader(new PaneHub());
  const same = cursors(await sync());
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const schedule = setTimeout;
  const delays = [];
  t.mock.method(globalThis, "setTimeout", (callback, ms) => {
    delays.push(ms);
    now += ms;
    return schedule(callback, 0);
  });
  assert.equal((await sync({ ...same, waitMs: 60000 })).unchanged, true);
  assert.deepEqual(delays, [5000]);
});

test("PaneHub accepts legacy RPC frame metadata and rejects a mixed run snapshot", async () => {
  const { state, sync } = reader(new PaneHub());
  const original = state.frame;
  const frameID = hexHash(JSON.stringify(original));
  state.frame = {
    ...original,
    frameID,
    stamp: "stamp",
    run: "run",
    thread: "thread",
  };
  assert.equal((await sync()).screenHash, frameID);
  state.chat = { run: "another run" };
  await assert.rejects(sync(), { definite: true });
});

test("agentName recognizes agy, Codex and Claude even when macOS Rex omits foreground path", () => {
  const uid = process.getuid();
  assert.equal(agentName({ user_id: uid, name: "agy", argv0: "agy" }), "agy");
  assert.equal(
    agentName({
      user_id: uid,
      name: "codex",
      argv0: "/Users/test/.nvm/bin/codex",
    }),
    "Codex",
  );
  assert.equal(
    agentName({ user_id: uid, name: "claude", argv0: "-claude" }),
    "Claude Code",
  );
  assert.equal(agentName({ user_id: uid + 1, name: "agy", argv0: "agy" }), null);
  assert.equal(agentName({ user_id: uid, name: "zsh", argv0: "-zsh" }), null);
});
