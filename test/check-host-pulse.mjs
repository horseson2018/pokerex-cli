import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Run, projectItem } from "../host/codex.mjs";
import { Rex } from "../host/rex.mjs";
import { Store } from "../host/store.mjs";
import {
  CatalogPulses,
  chatPulse,
  nextPulse,
  terminalPulse,
} from "../host/pulse.mjs";

const user = (id, text) => ({ id, type: "userMessage", text });
const turn = (id, ...items) => ({ id, items });

test("projectItem preserves image labels and clientUserMessageId", () => {
  const projected = projectItem({
    id: "server",
    type: "userMessage",
    clientUserMessageId: "op-1",
    content: [
      { type: "localImage", path: "/uploads/file-id.png" },
      { type: "text", text: "caption" },
    ],
  });
  assert.equal(projected.clientUserMessageId, "op-1");
  assert.match(projected.text, /file-id\.png/);
  assert.match(projected.text, /caption/);
});

test("bounded Rex blob read selects the last complete line after 5000 lines of scrollback", async () => {
  const rex = new Rex("unix:///fixture");
  const full = Buffer.from(
    Array.from({ length: 5000 }, (_, i) => String(i + 1)).join("\n") +
      "\nQA-LONG-HISTORY-TAIL\nsh-3.2$",
  );
  const target = { session: "s", block: "b" };
  let calls = 0;
  rex.call = async (dest, method, args) => {
    assert.deepEqual(dest, target);
    calls++;
    if (method === "format")
      return {
        id: 42,
        total: full.length,
        content: full.subarray(0, args.max_bytes).toString(),
      };
    assert.equal(method, "blob_read");
    assert.equal(args.offset, full.length - 2048);
    assert.ok(args.max_bytes >= 6 * 2048);
    assert.equal(args.id, 42);
    return { data: full.subarray(args.offset).toString(), eof: true };
  };
  assert.equal(
    terminalPulse(await rex.previewTail(target)),
    "QA-LONG-HISTORY-TAIL",
  );
  assert.equal(calls, 2);
  assert.equal(
    terminalPulse(
      ">_ OpenAI Codex (v0.173.0)\n/private/tmp/test/work\n› Ask Codex to do anything\nfixture default · /private/tmp/test/work\n← for agents · ? for shortcuts",
    ),
    undefined,
  );
});

test("terminal chrome and tools are excluded; unicode previews are at most 80 characters", () => {
  assert.equal(
    terminalPulse(
      "result ready\n\u001b[2m? for shortcuts\u001b[0m\n╰────╯\n❯",
    ),
    "result ready",
  );
  assert.equal(terminalPulse("❯\n─\n"), undefined);
  const chat = {
    turns: [
      turn(
        "t",
        user("a", "question"),
        { id: "b", type: "agentMessage", text: "一\n" + "🌿".repeat(100) },
        { type: "bash", text: "internal command" },
      ),
    ],
  };
  const sample = chatPulse(chat);
  assert.equal([...sample.preview].length, 80);
  assert.equal(sample.preview.includes("\n"), false);
  assert.deepEqual(nextPulse(undefined, sample, 1000), {
    ...sample,
    updatedAt: 1000,
  });
  assert.equal(
    nextPulse({ ...sample, updatedAt: 1000 }, sample, 0, 2000).updatedAt,
    1000,
  );
  assert.equal(
    nextPulse(
      { ...sample, updatedAt: 1000 },
      { ...sample, item: "next" },
      1000,
      2000,
    ).updatedAt,
    2000,
  );
});

test("catalog sampling is nonblocking, bounded, fair and scoped to the binding", async () => {
  const cache = new CatalogPulses(),
    releases = [];
  let concurrent = 0,
    peak = 0;
  const sample = async () => {
    peak = Math.max(peak, ++concurrent);
    await new Promise((done) => releases.push(done));
    concurrent--;
    return { preview: "result", updatedAt: 123 };
  };
  for (const k of ["a", "b", "c", "removed"])
    assert.equal(cache.get(k, sample), undefined);
  cache.retain(new Set(["a", "b", "c"]));
  await tick();
  assert.equal(releases.length, 2);
  releases.splice(0).forEach((done) => done());
  await tick();
  await tick();
  assert.equal(releases.length, 1);
  releases.pop()();
  await tick();
  assert.equal(cache.get("c", sample).updatedAt, 123);
  assert.equal(peak, 2);
  assert.equal(cache.entries.has("removed"), false);
});

test("saved history pulse survives fresh reads and stays stable on duplicate snapshots", () => {
  const store = new Store(":memory:");
  try {
    const run = {
      id: "r",
      thread: "t",
      snapshot: () => ({ turns: [turn("1", user("m", "message"))] }),
    };
    store.saveRun({ session: "s", block: "b" }, run);
    const first = store.get("pulse:b");
    assert.ok(first.updatedAt > 0);
    assert.equal(first.preview, "message");
    store.saveRun({ session: "s", block: "b" }, run);
    assert.deepEqual(store.get("pulse:b"), first);
    assert.equal(
      JSON.parse(store.history("b").history)[0].items[0].text,
      "message",
    );
  } finally {
    store.db.close();
  }
});

test("Codex page projection reverses only turns, keeps full items, cursor and displayable errors", async () => {
  const row = (n) => ({ id: "row-" + n, items: [] });
  const item = (id, text = id) => ({ id, type: "agentMessage", text });
  const run = new Run("", "", () => {});
  run.bind({ id: "thread" });
  const target = { thread: run.thread, run: run.id, cursor: "opaque" };
  const data = [
    { ...row(2), items: [item("user"), item("reply")], error: { message: "stopped" } },
    row(1),
  ];
  run.rpc = async (method, params) => {
    assert.equal(method, "thread/turns/list");
    assert.deepEqual(params, {
      threadId: "thread",
      cursor: "opaque",
      sortDirection: "desc",
      limit: 15,
      itemsView: "full",
    });
    return { data, nextCursor: "next" };
  };
  const result = await run.older(target);
  assert.equal(result.cursor, "next");
  assert.deepEqual(result.turns.map((v) => v.id), ["row-1", "row-2"]);
  assert.deepEqual(result.turns[1].items.map((v) => v.id), ["user", "reply"]);
  assert.equal(result.turns[1].error, "stopped");
  assert.equal(data[0].id, "row-2");
});

test("same-thread resume restores full turn and item order and preserves live-only deltas on a partial turn", () => {
  const row = (n) => ({ id: "row-" + n, items: [] });
  const item = (id, text = id) => ({ id, type: "agentMessage", text });
  const run = new Run("", "", () => {});
  const final = {
    ...row(2),
    status: "completed",
    items: [item("user"), item("tool"), item("reply")],
  };
  const liveReply = item("stream", "longer live delta");
  run.bind({
    id: "thread",
    turns: [
      { ...final, items: [final.items[2], final.items[0]] },
      { ...row(3), status: "inProgress", items: [item("tool"), liveReply] },
      row(4),
    ],
  });
  run.bind({
    id: "thread",
    turns: [
      row(1),
      final,
      {
        ...row(3),
        status: "inProgress",
        itemsView: "summary",
        items: [item("user"), item("tool"), item("stream", "older")],
      },
    ],
  });
  const got = run.snapshot().turns;
  assert.deepEqual(got.map((v) => v.id), ["row-1", "row-2", "row-3", "row-4"]);
  assert.deepEqual(got[1].items.map((v) => v.id), ["user", "tool", "reply"]);
  assert.deepEqual(got[2].items.map((v) => v.id), ["user", "tool", "stream"]);
  assert.equal(got[2].items[2].text, liveReply.text);
});
