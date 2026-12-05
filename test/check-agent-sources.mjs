// Synthetic source contracts. Interactive and relay evidence is collected separately.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  agyPage,
  candidates,
  codexPage,
  parseClaude,
} from "../host/agent-history.mjs";
import { Run } from "../host/codex.mjs";
import {
  ManualAgents,
  observerFile,
} from "../host/manual-agents.mjs";

test("Codex history uses the projected turn completion and falls back to its latest item time", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pf-codex-times-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const thread = randomUUID();
  const db = new DatabaseSync(join(dir, "thread_history_1.sqlite"));
  db.exec(`
    create table thread_turns(thread_id text, turn_id text, rollout_ordinal integer, status text, completed_at integer);
    create table thread_items(thread_id text, turn_id text, item_id text, rollout_ordinal integer,
      created_at_ms integer, completed_at_ms integer, item_json text);
  `);
  const addTurn = db.prepare("insert into thread_turns values(?,?,?,?,?)");
  const addItem = db.prepare("insert into thread_items values(?,?,?,?,?,?,?)");
  addTurn.run(thread, "projected", 1, "completed", 1796150003);
  addTurn.run(thread, "fallback", 2, "interrupted", null);
  addTurn.run(thread, "active", 3, "inProgress", null);
  for (const [i, turn, created, completed] of [
    [0, "projected", 1796150000000, 1796150001000],
    [0, "fallback", 1796150003000, 1796150004900],
    [1, "fallback", 1796150004000, null],
    [0, "active", 1796150005000, 1796150006000],
  ]) {
    const id = "item-" + i;
    addItem.run(thread, turn, id, i, created, completed, JSON.stringify({
      id, type: "agentMessage", text: id,
    }));
  }
  db.close();
  const latest = codexPage(dir, thread, null, 2);
  assert.deepEqual(latest.turns.map(({ id, endedAt }) => [id, endedAt]), [
    ["fallback", 1796150004900],
    ["active", undefined],
  ]);
  assert.equal(Object.hasOwn(latest.turns[1], "endedAt"), false);
  assert.deepEqual(latest.turns[0].items.map(({ id }) => id), ["item-0", "item-1"]);
  const older = codexPage(dir, thread, latest.cursor, 2);
  assert.equal(older.turns[0].endedAt, 1796150003000);
  assert.equal(older.cursor, null);
});

test("Codex completion times survive resume and appear in snapshot and older pages", async () => {
  const run = new Run("", "", () => {});
  const threadId = "thread";
  run.bind({ id: threadId });
  const event = (method, turn) => run.fromServer({ method, params: { threadId, turn } });
  event("turn/completed", { id: "server", status: "completed", completedAt: 1796150000 });
  const before = Date.now();
  event("turn/completed", { id: "local", status: "completed", completedAt: 0 });
  const after = Date.now();
  event("turn/started", { id: "active", status: "inProgress" });
  run.bind({
    id: threadId,
    turns: [
      { id: "local", status: "completed", items: [] },
      { id: "resumed", status: "completed", completedAt: 1796150001456, items: [] },
    ],
  });
  const byId = new Map(run.snapshot().turns.map((turn) => [turn.id, turn]));
  assert.equal(byId.get("server").endedAt, 1796150000000);
  assert.ok(byId.get("local").endedAt >= before && byId.get("local").endedAt <= after);
  assert.equal(byId.get("resumed").endedAt, 1796150001456);
  assert.equal(Object.hasOwn(byId.get("active"), "endedAt"), false);
  run.rpc = async () => ({
    nextCursor: null,
    data: [
      { id: "active", status: "inProgress", completedAt: 1796150002, items: [] },
      { id: "local", status: "completed", items: [] },
      { id: "older", status: "completed", completedAt: 1796150000, items: [] },
    ],
  });
  const older = await run.older({ thread: threadId, run: run.id });
  assert.deepEqual(older.turns.map(({ id, endedAt }) => [id, endedAt]), [
    ["older", 1796150000000],
    ["local", byId.get("local").endedAt],
    ["active", undefined],
  ]);
  assert.equal(Object.hasOwn(older.turns[2], "endedAt"), false);
});

test("Codex only reports new successful completion events for its current thread", () => {
  const completed = [];
  const run = new Run("", "", (_, turn) => {
    if (turn) completed.push(turn);
  });
  const threadId = "thread";
  run.bind({ id: threadId, turns: [{ id: "history", status: "completed", items: [] }] });
  const finish = (id, status, thread = threadId) => run.fromServer({
    method: "turn/completed",
    params: { threadId: thread, turn: { id, status } },
  });
  finish("history", "completed");
  finish("other", "completed", "other-thread");
  finish("failed", "failed");
  finish("interrupted", "interrupted");
  finish("live", "completed");
  finish("live", "completed");
  assert.deepEqual(completed, ["live"]);
});

test("agy archive selection exposes metadata, checks exact workspace and pages source chunks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pf-index-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const thread = randomUUID(),
    other = randomUUID();
  const db = new DatabaseSync(join(dir, "conversation_summaries.db"));
  db.exec(
    "create table conversation_summaries(conversation_id text,workspace_uris text,last_modified_time integer,preview text);create virtual table conversations_fts using fts5(conversation_id,chunk_index,user_body,agent_body)",
  );
  const add = db.prepare("insert into conversation_summaries values(?,?,?,?)");
  add.run(thread, '["file:///test/work"]', 1796150000, "private preview");
  add.run(other, '["file:///test/work-other"]', 1796150001, "foreign");
  for (let index = 0; index < 3; index++)
    db.prepare("insert into conversations_fts values(?,?,?,?)").run(
      thread,
      index,
      "repeated text",
      "agent" + index,
    );
  db.close();
  assert.deepEqual(candidates("agy", dir, "/test/work"), [
    { id: thread, updated: 1796150000000 },
  ]);
  assert.equal(candidates("agy", dir, "/test/work", other).length, 0);
  const page = agyPage(dir, thread, null, 2);
  assert.deepEqual(
    page.turns.map((t) => t.id),
    ["chunk-1", "chunk-2"],
  );
  assert.equal(page.turns[0].items[0].type, "历史索引 · 用户");
  assert.deepEqual(
    agyPage(dir, thread, page.cursor, 2).turns.map((t) => t.id),
    ["chunk-0"],
  );
});

test("agyPage prefers live brain transcript.jsonl when present and pages step turns", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pf-agy-transcript-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const thread = randomUUID();
  const logsDir = join(dir, "brain", thread, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  const rows = [
    {
      step_index: 0,
      type: "USER_INPUT",
      created_at: 1796150000,
      content: "<USER_REQUEST>\n检查 agy 会话\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nignored",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      timestamp: 1796150001000,
      tool_calls: [{ name: "run_command", args: { toolSummary: '"Inspect panes"' } }],
      content: "已完成检查。",
    },
    { type: "GENERIC", created_at: new Date(1796150002500).toISOString() },
    {
      step_index: 2,
      type: "USER_INPUT",
      timestamp: 1796150003,
      content: "继续修复",
    },
    {
      step_index: 3,
      type: "PLANNER_RESPONSE",
      createdAt: 1796150004000,
      content: "修复已完成。",
    },
  ];
  await writeFile(
    join(logsDir, "transcript.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  const first = agyPage(dir, thread, null, 1);
  assert.deepEqual(
    first.turns.map((turn) => turn.id),
    ["step-2"],
  );
  assert.equal(first.turns[0].items[0].text, "继续修复");
  assert.equal(first.turns[0].items[1].text, "修复已完成。");
  assert.equal(first.turns[0].endedAt, 1796150004000);
  const older = agyPage(dir, thread, first.cursor, 5);
  assert.deepEqual(
    older.turns.map((turn) => turn.id),
    ["step-0"],
  );
  assert.equal(older.turns[0].items[0].text, "检查 agy 会话");
  assert.equal(older.turns[0].items[1].text, "Inspect panes");
  assert.equal(older.turns[0].items[2].text, "已完成检查。");
  assert.equal(older.turns[0].endedAt, 1796150002500);
  assert.equal(older.cursor, null);
  rows.push({ step_index: 4, type: "USER_INPUT", created_at: 1796150005000, content: "still running" });
  await writeFile(join(logsDir, "transcript.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  assert.equal(Object.hasOwn(agyPage(dir, thread, null, 1).turns[0], "endedAt"), false);
});

test("Claude canonical branch excludes foreign conversation and side chains, updates tool result by ID", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pf-transcript-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const thread = randomUUID(),
    cwd = "/test/work",
    file = join(dir, "log");
  const row = (uuid, parentUuid, type, content, overrides = {}) =>
    JSON.stringify({
      uuid,
      parentUuid,
      type,
      cwd,
      sessionId: thread,
      message: { content },
      ...overrides,
    });
  const rows = [
    row("u", null, "user", "重复", { timestamp: "2026-12-03T11:30:00Z" }),
    row("a", "u", "assistant", [
      {
        type: "tool_use",
        name: "Read",
        id: "tool",
        input: { file_path: "sample" },
      },
    ]),
    row("r", "a", "user", [
      { type: "tool_result", tool_use_id: "tool", content: "done" },
    ], { timestamp: "2026-12-03T11:30:02.420Z" }),
    row("u2", "r", "user", "重复"),
    row("a2", "u2", "assistant", [{ type: "text", text: "reply" }], {
      timestamp: "2026-12-03T11:31:05Z",
    }),
    row("side", "a2", "assistant", [{ type: "text", text: "private-side" }], {
      isSidechain: true,
      timestamp: "2026-12-03T12:00:00Z",
    }),
    row("foreign", "a2", "user", "private-foreign", {
      sessionId: randomUUID(),
    }),
    "{unfinished",
  ];
  await writeFile(file, rows.join("\n"));
  const { turns } = await parseClaude(file, thread, cwd);
  assert.deepEqual(
    turns.map((t) => t.id),
    ["u", "u2"],
  );
  assert.equal(turns[0].items.find((v) => v.id === "tool").output, "done");
  assert.equal(turns[0].endedAt, Date.parse("2026-12-03T11:30:02.420Z"));
  assert.equal(turns[1].endedAt, Date.parse("2026-12-03T11:31:05Z"));
  assert.doesNotMatch(JSON.stringify(turns), /private-/);
});

test("hook duplicate index merges once, gap and final hide preview", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pf-observe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const thread = randomUUID(),
    cwd = "/work",
    id = randomUUID(),
    turn = randomUUID();
  const agents = new ManualAgents(new Map(), dir);
  agents.claude = dir;
  await mkdir(join(dir, "projects", "-work"), { recursive: true });
  await mkdir(join(dir, "observations"));
  const file = join(dir, "projects", "-work", thread + ".jsonl");
  const history =
    JSON.stringify({
      sessionId: thread,
      cwd,
      uuid: "q",
      parentUuid: null,
      type: "user",
      message: { content: "hello" },
    }) + "\n";
  await writeFile(file, history);
  const m = {
    agent: "Claude Code",
    pid: 42,
    started: 21,
    cwd,
    registered: thread,
  };
  const batch = (index) => ({
    type: "batch",
    id,
    turn,
    index,
    text: String(index),
    final: false,
  });
  const rows = [
    { type: "prompt", offset: 0 },
    batch(0),
    batch(0),
    batch(1),
    batch(0),
  ];
  async function page() {
    await writeFile(
      observerFile(dir, m.pid, m.started, thread),
      rows.map((x) => JSON.stringify(x)).join("\n") + "\n",
    );
    return agents.page(m, thread, null, 20);
  }
  assert.equal((await page()).preview.text, "01");
  rows.push(batch(3));
  assert.equal((await page()).preview, undefined);
  rows.pop();
  rows.push({ ...batch(2), final: true });
  assert.equal((await page()).preview, undefined);
});

test("parseClaude omits endedAt on partial assistant turn when stop_reason is null", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pf-claude-partial-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const thread = randomUUID();
  const cwd = "/work";
  const file = join(dir, `${thread}.jsonl`);
  const t1 = "2026-12-03T10:10:00.000Z";
  const t2 = "2026-12-03T10:12:00.000Z";
  const t3 = "2026-12-03T10:15:00.000Z";
  const rows = [
    { sessionId: thread, cwd, uuid: "u1", parentUuid: null, type: "user", timestamp: t1, message: { content: "q1" } },
    { sessionId: thread, cwd, uuid: "a1", parentUuid: "u1", type: "assistant", timestamp: t1, message: { stop_reason: "end_turn", content: [{ type: "text", text: "done 1" }] } },
    { sessionId: thread, cwd, uuid: "u2", parentUuid: "a1", type: "user", timestamp: t2, message: { content: "q2" } },
    { sessionId: thread, cwd, uuid: "a2", parentUuid: "u2", type: "assistant", timestamp: t2, message: { stop_reason: "end_turn", content: [{ type: "text", text: "done 2" }] } },
    { sessionId: thread, cwd, uuid: "u3", parentUuid: "a2", type: "user", timestamp: t3, message: { content: "q3" } },
    { sessionId: thread, cwd, uuid: "a3", parentUuid: "u3", type: "assistant", timestamp: t3, message: { stop_reason: null, content: [{ type: "text", text: "partial..." }] } },
  ];
  await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const { turns } = await parseClaude(file, thread, cwd);
  assert.equal(turns.length, 3);
  assert.equal(turns[0].endedAt, Date.parse(t1));
  assert.equal(turns[1].endedAt, Date.parse(t2));
  assert.equal(turns[2].endedAt, undefined);
});
