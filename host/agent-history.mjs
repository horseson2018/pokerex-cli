// Readers never start or resume an agent. Candidate queries select identifiers
// and timestamps only. Bodies are opened only for a selected conversation.
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { join, relative, basename, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { projectItem, timestampMs } from "./codex.mjs";

export const uuid = (s) =>
  typeof s === "string" &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s);
async function confined(root, path) {
  const base = await realpath(root);
  const file = await realpath(path);
  const rel = relative(base, file);
  if (!rel || rel.startsWith("..") || isAbsolute(rel))
    throw Error("来源路径已变更");
  return file;
}
function query(root, name, read) {
  const db = new DatabaseSync(join(root, name), { readOnly: true });
  try {
    db.exec("pragma query_only=on; pragma trusted_schema=off");
    return read(db);
  } finally {
    db.close();
  }
}
function sourceTime(value) {
  return timestampMs(value) ?? null;
}
function indexedHere(value, cwd) {
  const same = (path) => {
    if (typeof path !== "string") return false;
    try {
      return (
        path === cwd ||
        (path.startsWith("file:") && fileURLToPath(path) === cwd)
      );
    } catch {
      return false;
    }
  };
  if (same(value)) return true;
  try {
    const paths = JSON.parse(value);
    return Array.isArray(paths) && paths.some(same);
  } catch {
    return false;
  }
}
export function candidates(agent, root, cwd, exact) {
  if (exact && !uuid(exact)) return [];
  if (agent === "Codex") {
    return query(root, "state_5.sqlite", (db) =>
      db
        .prepare(
          "select id,updated_at*1000 as updated from threads where cwd=? and archived=0" +
            (exact ? " and id=?" : "") +
            " order by updated_at desc,id limit 80",
        )
        .all(cwd, ...(exact ? [exact] : []))
        .filter((row) => uuid(row.id)),
    );
  }
  if (agent === "agy") {
    return query(root, "conversation_summaries.db", (db) =>
      db
        .prepare(
          "select conversation_id as id,workspace_uris,last_modified_time as updated from conversation_summaries where " +
            (exact ? "conversation_id=?" : "instr(workspace_uris,?)>0") +
            " order by last_modified_time desc limit 100",
        )
        .all(exact || cwd)
        .filter((row) => uuid(row.id) && indexedHere(row.workspace_uris, cwd))
        .map(({ id, updated }) => ({ id, updated: sourceTime(updated) })),
    );
  }
  return [];
}
export function codexThreadByName(root, cwd, title) {
  if (!cwd || !title) return [];
  try {
    return query(root, "state_5.sqlite", (db) =>
      db
        .prepare(
          "select id,updated_at*1000 as updated from threads where cwd=? and archived=0 and name=? order by updated_at desc,id limit 2",
        )
        .all(cwd, title)
        .filter((row) => uuid(row.id)),
    );
  } catch {
    return [];
  }
}
function cleanAgyUserText(raw) {
  if (typeof raw !== "string") return "";
  const req = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  const text = req ? req[1] : raw.replace(/<ADDITIONAL_METADATA>[\s\S]*$/, "");
  return text.trim();
}
function cleanArgValue(v) {
  if (typeof v !== "string") return "";
  const trimmed = v.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {}
  }
  return trimmed;
}
export function agyTranscriptFile(root, thread) {
  if (!uuid(thread)) return null;
  const candidate = join(
    root,
    "brain",
    thread,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  if (!existsSync(candidate)) return null;
  try {
    const base = realpathSync(root);
    const file = realpathSync(candidate);
    const rel = relative(base, file);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return file;
  } catch {
    return null;
  }
}
export function agyTranscriptMtime(root, thread) {
  const file = agyTranscriptFile(root, thread);
  if (!file) return 0;
  try {
    return statSync(file).mtimeMs || 0;
  } catch {
    return 0;
  }
}
function agyTranscriptPage(root, thread, cursor, limit) {
  if (cursor != null && !/^step-\d+$/.test(cursor)) return null;
  const file = agyTranscriptFile(root, thread);
  if (!file) return null;
  const lines = readFileSync(file, "utf8").split("\n");
  const turns = [];
  let current = null;
  let lastTime;
  let finished = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const idx = Number.isInteger(row.step_index) ? row.step_index : turns.length;
    const at =
      timestampMs(row.timestamp) ??
      timestampMs(row.createdAt) ??
      timestampMs(row.created_at);
    if (row.type === "USER_INPUT") {
      const text = cleanAgyUserText(row.content);
      if (!text) continue;
      if (current && lastTime) current.endedAt = lastTime;
      current = {
        id: "step-" + idx,
        items: [{ id: "step-" + idx + "-u", type: "userMessage", text }],
      };
      turns.push(current);
      lastTime = at;
      finished = false;
      continue;
    }
    if (current && at) lastTime = at;
    if (row.type === "PLANNER_RESPONSE") {
      const tools = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      const reply = typeof row.content === "string" ? row.content.trim() : "";
      if (!tools.length && !reply) continue;
      if (!current) {
        current = { id: "step-" + idx, items: [] };
        turns.push(current);
        lastTime = at;
      }
      tools.forEach((tc, i) => {
        const args = tc?.args || {};
        const label =
          cleanArgValue(args.toolSummary) ||
          cleanArgValue(args.CommandLine) ||
          cleanArgValue(args.Path) ||
          tc?.name ||
          "tool";
        current.items.push({
          id: "step-" + idx + "-t" + i,
          type: tc?.name || "tool",
          text: label,
          status: "completed",
        });
      });
      if (reply) {
        current.items.push({
          id: "step-" + idx + "-a",
          type: "agentMessage",
          text: reply,
        });
      }
      finished = !!reply && tools.length === 0;
      continue;
    }
    if (row.type === "ERROR_MESSAGE" && typeof row.content === "string" && row.content.trim()) {
      if (!current) {
        current = { id: "step-" + idx, items: [] };
        turns.push(current);
        lastTime = at;
      }
      current.items.push({
        id: "step-" + idx + "-e",
        type: "error",
        text: row.content.trim(),
      });
      finished = true;
    }
  }
  if (current && finished && lastTime) current.endedAt = lastTime;
  if (!turns.length) return null;
  const end =
    cursor == null ? turns.length : turns.findIndex((t) => t.id === cursor);
  if (end < 0) throw Error("历史游标已失效");
  const start = Math.max(0, end - limit);
  return {
    turns: turns.slice(start, end),
    cursor: start ? turns[start].id : null,
  };
}
export function codexPage(root, thread, cursor, limit) {
  return query(root, "thread_history_1.sqlite", (db) => {
    const columns = (table) =>
      new Set(db.prepare(`pragma table_info(${table})`).all().map(({ name }) => name));
    const turnColumns = columns("thread_turns");
    const itemColumns = columns("thread_items");
    const completed = turnColumns.has("completed_at") ? "completed_at" : "NULL";
    const itemCompleted = itemColumns.has("completed_at_ms") ? "completed_at_ms" : "NULL";
    const itemCreated = itemColumns.has("created_at_ms") ? "created_at_ms" : "NULL";
    const before = cursor
      ? db
          .prepare(
            "select rollout_ordinal from thread_turns where thread_id=? and turn_id=?",
          )
          .get(thread, cursor)?.rollout_ordinal
      : null;
    if (cursor && before == null) throw Error("历史游标已失效");
    const rows = db
      .prepare(
        `select turn_id,status,${completed} as completed from thread_turns where thread_id=? ` +
          (cursor ? "and rollout_ordinal<? " : "") +
          "order by rollout_ordinal desc limit ?",
      )
      .all(thread, ...(cursor ? [before] : []), limit + 1);
    const more = rows.length > limit;
    const items = db.prepare(
      `select item_json,${itemCompleted} as completed,${itemCreated} as created
       from thread_items where thread_id=? and turn_id=? order by rollout_ordinal,item_id`,
    );
    const turns = rows
      .slice(0, limit)
      .reverse()
      .map((r) => {
        const records = items.all(thread, r.turn_id);
        // The turn column uses seconds; item times are already in milliseconds.
        const endedAt =
          !/^in_?progress$/i.test(r.status) &&
          (timestampMs(r.completed) ??
            records.reduce(
              (latest, item) =>
                Math.max(
                  latest,
                  timestampMs(item.completed) ?? timestampMs(item.created) ?? 0,
                ),
              0,
            ));
        return {
          id: r.turn_id,
          status: r.status,
          items: records.map((i) => projectItem(JSON.parse(i.item_json))),
          ...(endedAt && { endedAt }),
        };
      });
    return { turns, cursor: more ? turns[0].id : null };
  });
}
export function agyPage(root, thread, cursor, limit) {
  const fromTranscript = agyTranscriptPage(root, thread, cursor, limit);
  if (fromTranscript) return fromTranscript;
  if (cursor != null && !/^chunk-\d+$/.test(cursor))
    throw Error("历史游标已失效");
  return query(root, "conversation_summaries.db", (db) => {
    const rows = db
      .prepare(
        "select chunk_index,user_body,agent_body from conversations_fts where conversation_id=? " +
          (cursor ? "and cast(chunk_index as integer)<? " : "") +
          "order by cast(chunk_index as integer) desc limit ?",
      )
      .all(thread, ...(cursor ? [Number(cursor.slice(6))] : []), limit + 1);
    const turns = rows
      .slice(0, limit)
      .reverse()
      .map((r) => {
        const id = "chunk-" + r.chunk_index;
        return {
          id,
          items: [
            ["用户", r.user_body],
            ["Agent", r.agent_body],
          ]
            .filter(([, v]) => typeof v === "string" && v.length)
            .map(([role, text]) => ({
              id: id + role,
              type: "历史索引 · " + role,
              text,
            })),
        };
      });
    return { turns, cursor: rows.length > limit ? turns[0].id : null };
  });
}

export async function claudeCandidates(root, cwd, exact) {
  // Claude sanitizes its project directory name. Exact session/cwd are also
  // checked inside the selected transcript since directory names can collide.
  const dir = await confined(
    root,
    join(root, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")),
  );
  const entries = await readdir(dir, { withFileTypes: true });
  const files = entries.filter(
    (e) =>
      e.isFile() &&
      e.name.endsWith(".jsonl") &&
      uuid(basename(e.name, ".jsonl")) &&
      (!exact || e.name === exact + ".jsonl"),
  );
  const rows = await Promise.all(
    files.map(async (f) => ({
      id: basename(f.name, ".jsonl"),
      updated: (await stat(join(dir, f.name))).mtimeMs,
    })),
  );
  return rows.sort((a, b) => b.updated - a.updated).slice(0, 80);
}
export async function claudeFile(root, cwd, thread) {
  if (!uuid(thread)) throw Error("无效对话 ID");
  return confined(
    root,
    join(
      root,
      "projects",
      cwd.replace(/[^a-zA-Z0-9]/g, "-"),
      thread + ".jsonl",
    ),
  );
}
function readableText(content) {
  if (typeof content === "string") return content;
  return (Array.isArray(content) ? content : [])
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}
export async function parseClaude(file, thread, cwd) {
  const nodes = new Map();
  let leaf;
  let offset = 0;
  let lastAssistant = -1;
  const input = createReadStream(file, { encoding: "utf8" });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      const at = offset;
      offset += Buffer.byteLength(line) + 1;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        row.sessionId !== thread ||
        row.isSidechain ||
        !row.uuid ||
        (row.cwd && row.cwd !== cwd)
      )
        continue;
      if (row.type === "assistant") lastAssistant = at;
      nodes.set(row.uuid, {
        parent: row.parentUuid,
        row: row.type === "user" || row.type === "assistant" ? row : undefined,
      });
      if ((row.type === "user" || row.type === "assistant") && row.cwd === cwd)
        leaf = row.uuid;
    }
  } finally {
    input.destroy();
  }
  const path = [],
    seen = new Set();
  while (leaf && nodes.has(leaf) && !seen.has(leaf)) {
    seen.add(leaf);
    const node = nodes.get(leaf);
    if (node.row) path.push(node.row);
    leaf = node.parent;
  }
  const turns = [],
    tools = new Map();
  let current;
  let lastTime;
  let finished = false;
  for (const row of path.reverse()) {
    const parts = row.message?.content;
    if (row.type === "user" && !row.isMeta && readableText(parts)) {
      if (current && lastTime) current.endedAt = lastTime;
      current = {
        id: row.uuid,
        items: [
          { id: row.uuid, type: "userMessage", text: readableText(parts) },
        ],
      };
      turns.push(current);
      lastTime = undefined;
      finished = false;
    }
    if (!current) continue;
    const at = Date.parse(row.timestamp);
    if (at > 0) lastTime = at;
    const stopReason = row.message?.stop_reason;
    const completedAssistant =
      row.type === "assistant" &&
      stopReason !== null &&
      stopReason !== "tool_use";
    if (!Array.isArray(parts)) {
      if (row.type === "assistant")
        finished = completedAssistant && !!readableText(parts);
      continue;
    }
    if (row.type === "assistant")
      finished =
        completedAssistant &&
        parts.some((p) => p.type === "text") &&
        !parts.some((p) => p.type === "tool_use");
    parts.forEach((p, index) => {
      if (row.type === "assistant" && p.type === "text")
        current.items.push({
          id: row.uuid + "-" + index,
          type: "agentMessage",
          text: p.text,
        });
      if (row.type === "assistant" && p.type === "tool_use") {
        const item = {
          id: p.id,
          type: p.name,
          text: p.input?.command || p.input?.file_path || p.name,
        };
        current.items.push(item);
        tools.set(p.id, item);
      }
      if (p.type === "tool_result" && tools.has(p.tool_use_id)) {
        const item = tools.get(p.tool_use_id);
        item.output = readableText(p.content);
        item.status = p.is_error ? "failed" : "completed";
      }
    });
  }
  if (current && finished && lastTime) current.endedAt = lastTime;
  return { turns, lastAssistant };
}
