import { execFile } from "node:child_process";
import { promisify, stripVTControlCharacters } from "node:util";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { open, readFile, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { Rex } from "./rex.mjs";
import {
  agyPage,
  agyTranscriptMtime,
  agyTranscriptFile,
  candidates,
  claudeCandidates,
  claudeFile,
  codexPage,
  codexThreadByName,
  parseClaude,
  uuid,
} from "./agent-history.mjs";

const exec = promisify(execFile);
const digest = (x) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
const deny = (message) => Object.assign(Error(message), { definite: true });
const recentChoices = (rows) =>
  [...rows].sort((a, b) => b.updated - a.updated).slice(0, 8);
export const observerFile = (state, pid, started, thread) =>
  join(state, "observations", digest([pid, started, thread]) + ".jsonl");
export function agentName(f) {
  if (!f || f.user_id !== process.getuid()) return null;
  const names = [f.path, f.invoked_path, f.argv0, f.name]
    .filter((v) => typeof v === "string" && v.length > 0)
    .map((v) => basename(v.replace(/^-+/, "")));
  if (names.includes("codex")) return "Codex";
  if (names.includes("agy")) return "agy";
  if (
    names.includes("claude") ||
    (basename(f.invoked_path || "") === "claude" &&
      /\/claude\/versions\//.test(f.path || ""))
  )
    return "Claude Code";
  return null;
}
export async function agyRegistration(root, pid) {
  try {
    const { stdout } = await exec(
      "/usr/sbin/lsof",
      ["-n", "-P", "-a", "-p", String(pid), "-Fn"],
      { env: { ...process.env, LC_ALL: "C" }, timeout: 1200 },
    );
    const prefix = root.endsWith("/") ? root : root + "/";
    const primary = new Set();
    const brain = new Set();
    for (const line of stdout.split("\n")) {
      if (!line.startsWith("n")) continue;
      const p = line.slice(1);
      if (!p.startsWith(prefix)) continue;
      const rel = p.slice(prefix.length);
      const lockMatch = rel.match(
        /^(?:presence\/([0-9a-f-]{36})\.lock|conversations\/([0-9a-f-]{36})\.db(?:-wal|-shm)?)$/i,
      );
      if (lockMatch) {
        const id = lockMatch[1] || lockMatch[2];
        if (uuid(id)) primary.add(id);
        continue;
      }
      const brainMatch = rel.match(/^brain\/([0-9a-f-]{36})(?:\/|$)/i);
      if (brainMatch && uuid(brainMatch[1])) brain.add(brainMatch[1]);
    }
    if (primary.size === 1) return [...primary][0];
    if (primary.size === 0 && brain.size === 1) return [...brain][0];
    return "";
  } catch {
    return "";
  }
}
export async function claudeRegistration(root, pid) {
  try {
    const r = JSON.parse(
      await readFile(join(root, "sessions", pid + ".json"), "utf8"),
    );
    return r.kind === "interactive" &&
      r.pid === pid &&
      uuid(r.sessionId) &&
      Number.isFinite(r.startedAt)
      ? r
      : null;
  } catch {
    return null;
  }
}
async function observation(file) {
  let fd;
  try {
    fd = await open(file, "r");
    const { size } = await fd.stat(),
      len = Math.min(size, 1 << 20);
    const bytes = Buffer.alloc(len);
    const { bytesRead } = await fd.read(bytes, 0, len, size - len);
    const lines = bytes.subarray(0, bytesRead).toString("utf8").split("\n");
    if (size > len) lines.shift();
    const closed = new Set();
    let preview = null,
      baseline = null,
      registered = false;
    for (const line of lines) {
      if (!line) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      registered = true;
      if (row.type === "prompt") {
        preview = null;
        baseline = row.offset;
        closed.clear();
      }
      if (row.type === "end" || row.type === "stop") {
        preview = null;
        baseline = null;
      }
      if (row.type === "end") registered = false;
      if (row.type !== "batch" || baseline == null) continue;
      const key = row.turn + "/" + row.id;
      if (closed.has(key)) continue;
      const sameMessage = preview?.id === row.id && preview.turn === row.turn;
      if (row.final) {
        closed.add(key);
        if (sameMessage) preview = null;
        continue;
      }
      if (!sameMessage && row.index === 0) {
        if (preview) closed.add(preview.turn + "/" + preview.id);
        preview = { id: row.id, turn: row.turn, next: 0, text: "", baseline };
      }
      if (!preview || preview.id !== row.id || preview.turn !== row.turn)
        continue;
      if (row.index > preview.next) {
        closed.add(key);
        preview = null;
        continue;
      }
      if (row.index === preview.next) {
        preview.text += row.text;
        preview.next++;
      }
    }
    return { registered, preview };
  } catch {
    return { registered: false, preview: null };
  } finally {
    await fd?.close();
  }
}
export class ManualAgents {
  constructor(store, state) {
    this.store = store;
    this.state = state;
    this.codex = process.env.CODEX_HOME || join(homedir(), ".codex");
    this.claude = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    this.agy = join(homedir(), ".gemini", "antigravity-cli");
    this.cache = new Map();
    this.targets = new WeakMap();
  }
  async identity(front) {
    const agent = agentName(front);
    if (!agent) return null;
    const pid = front.pid,
      cwd = front.cwd;
    if (!Number.isSafeInteger(pid) || pid <= 0 || !cwd) return null;
    const { stdout } = await exec(
      "/bin/ps",
      ["-p", String(pid), "-o", "lstart="],
      {
        env: { ...process.env, LC_ALL: "C" },
        timeout: 1500,
      },
    );
    const birth = Date.parse(stdout.trim());
    if (!Number.isFinite(birth)) return null;
    let reg;
    if (agent === "Claude Code")
      reg = await claudeRegistration(this.claude, pid);
    if (
      reg &&
      (reg.cwd !== cwd ||
        reg.startedAt < birth - 1000 ||
        reg.startedAt > birth + 60000)
    )
      reg = null;
    let registered = reg?.sessionId || "";
    if (agent === "agy") {
      const agyId = await agyRegistration(this.agy, pid);
      if (agyId) {
        try {
          if (candidates("agy", this.agy, cwd, agyId).some((r) => r.id === agyId))
            registered = agyId;
        } catch {}
      }
    }
    const m = {
      agent,
      pid,
      birth,
      cwd,
      registered,
      started: reg?.startedAt || 0,
    };
    const read = Rex.foregroundScreenReader(front);
    if (agent === "Codex" && read) this.targets.set(m, { read });
    return m;
  }
  root(m) {
    return m.agent === "Codex"
      ? this.codex
      : m.agent === "agy"
        ? this.agy
        : this.claude;
  }
  async choices(m, exact) {
    if (m.agent === "Claude Code")
      return claudeCandidates(this.claude, m.cwd, exact);
    return candidates(m.agent, this.root(m), m.cwd, exact);
  }
  // Snapshot of the other candidates at selection time.
  peers(rows, id) {
    return digest(
      rows
        .filter((row) => row.id !== id)
        .map((row) => [row.id, row.updated])
        .sort(),
    );
  }
  async checkChoice(m, run) {
    const key = "association:" + run;
    const choice = this.store.get(key);
    if (!choice || m.registered) return;
    const rows = await this.choices(m).catch(() => null);
    if (!rows) return;
    if (!rows.some((row) => row.id === choice.id)) {
      const exact = await this.choices(m, choice.id).catch(() => null);
      if (
        exact &&
        !exact.some((row) => row.id === choice.id) &&
        this.store.get(key)?.token === choice.token
      )
        this.store.set(key, null);
      return;
    }
    // /new can switch threads without replacing the Codex PID or deleting
    // its archive. Rotate this pane's run only with positive screen evidence.
    const target = this.targets.get(m);
    if (!target?.baseRun || this.peers(rows, choice.id) === choice.peers)
      return;
    const recent = recentChoices(rows);
    if (!recent.some((row) => row.id === choice.id)) return;
    const text = await target.read().catch(() => "");
    const match = await this.#matchScreen(m, text, rows, recent);
    if (!match.matched || this.store.get(key)?.token !== choice.token) return;
    if (match.id === choice.id) {
      this.store.set(key, { ...choice, peers: match.peers });
    } else if (
      (this.store.get("current-run:" + target.baseRun) ?? target.baseRun) ===
      run
    ) {
      this.store.set("current-run:" + target.baseRun, randomUUID());
    }
  }
  binding(m, s, b, instance, stamp) {
    const baseRun = digest([instance, s, b, m.pid, m.birth, m.agent, stamp]);
    const target = this.targets.get(m);
    if (target) target.baseRun = baseRun;
    const run = target
      ? (this.store.get("current-run:" + baseRun) ?? baseRun)
      : baseRun;
    const selected = this.store.get("association:" + run);
    const thread = m.registered || selected?.id || "";
    return {
      run,
      thread,
      agent: m.agent,
      mode: thread ? "history" : "terminal",
      manual: true,
      ptyWritable: true,
      association: m.registered
        ? "process"
        : selected?.auto
          ? "screen"
          : thread
            ? "chosen"
            : "none",
      source:
        m.agent === "agy"
          ? "agy 对话记录"
          : m.agent === "Codex"
            ? "Codex 原生轮次"
            : "Claude 主会话记录",
      actions: { send: false, steer: false, interrupt: false, answer: false },
    };
  }
  async associate(m, binding, id) {
    if (m.registered) throw deny("当前进程已有可验证的会话");
    if (!uuid(id) || !(await this.choices(m, id)).some((v) => v.id === id))
      throw deny("候选不属于当前目标");
    const rows = await this.choices(m);
    return { id, peers: this.peers(rows, id), token: randomUUID() };
  }
  async autoAssociateByScreen(m, screenText) {
    if (m.registered)
      return { matched: true, id: m.registered, confidence: "process" };
    const rows = await this.choices(m).catch(() => []);
    const plain = stripVTControlCharacters(screenText ?? "");
    if (m.agent === "Codex" && m.cwd && plain) {
      const titleMatches = [
        ...plain.matchAll(/·\s+([^\n·]+?)\s+·\s+Context\b/g),
      ];
      const title = titleMatches.at(-1)?.[1]?.trim();
      if (title) {
        const byName = codexThreadByName(this.codex, m.cwd, title);
        if (byName.length === 1) {
          const id = byName[0].id;
          return {
            matched: true,
            id,
            peers: this.peers(rows, id),
            token: randomUUID(),
            confidence: "screen",
          };
        }
      }
      const screenUuids = [
        ...new Set(
          plain.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi) || [],
        ),
      ];
      const exactMatches = rows.filter((r) =>
        screenUuids.some((u) => u.toLowerCase() === r.id.toLowerCase()),
      );
      if (exactMatches.length === 1) {
        const id = exactMatches[0].id;
        return {
          matched: true,
          id,
          peers: this.peers(rows, id),
          token: randomUUID(),
          confidence: "screen",
        };
      }
    }
    return this.#matchScreen(m, screenText, rows, recentChoices(rows));
  }
  async #matchScreen(m, screenText, rows, recent) {
    const miss = { matched: false, candidatesCount: recent.length };
    const normalize = (text) => text.trim().replace(/\s+/gu, " ");
    const stripMd = (text) => normalize(text.replace(/[*`_]/gu, ""));
    const fragments = stripVTControlCharacters(screenText ?? "")
      .split(/\r?\n/)
      .map((line) =>
        normalize(
          line.replace(/^\s*[│┃>›❯•●■]\s*/u, "").replace(/[│┃]\s*$/u, ""),
        ),
      )
      .filter(
        (line) =>
          (line.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 6 &&
          !/^(?:[$%#]\s|[\w.-]+@[\w.-]+|\/\w+\b|[~\/][^\s]*\s*[$%#]|(?:Ask Codex|Claude Code|OpenAI Codex|Welcome to|Try ["']|Press |Esc to |Tip:|Worked for |⚠\s*Heads up|breakdown\.?$|Conversation interrupted|\+\s*\d+\s+line||←\s*for agents)|.*(?:for shortcuts|context left|shift\+tab to cycle|f2 to view|weekly\s+\d+%\s+left|Context\s+\d+%\s+used))/i.test(
            line,
          ),
      )
      .slice(-12);
    if (!fragments.length || m.registered) return miss;
    let id;
    for (const candidate of recent) {
      // An unreadable candidate cannot be ruled out as a second match.
      const page = await this.page(m, candidate.id, null, 5).catch(() => null);
      if (!page) return miss;
      const hit = page.turns.some((turn) =>
        turn.items.some((item) => {
          if (
            ![
              "userMessage",
              "agentMessage",
              "历史索引 · 用户",
              "历史索引 · Agent",
            ].includes(item.type) ||
            typeof item.text !== "string"
          )
            return false;
          const body = normalize(item.text);
          const plainBody = stripMd(item.text);
          return fragments.some(
            (fragment) =>
              body.includes(fragment) || plainBody.includes(stripMd(fragment)),
          );
        }),
      );
      if (hit) {
        if (id) return miss;
        id = candidate.id;
      }
    }
    return id
      ? {
          matched: true,
          id,
          peers: this.peers(rows, id),
          token: randomUUID(),
          confidence: "screen",
        }
      : miss;
  }
  async catalogSource(m, thread) {
    if (m.agent === "Claude Code") {
      const info = await stat(await claudeFile(this.claude, m.cwd, thread));
      return { at: info.mtimeMs, small: info.size <= 256 * 1024 };
    }
    const source = (await this.choices(m, thread)).find(
      (row) => row.id === thread,
    );
    if (!source) return;
    const file = m.agent === "agy" && agyTranscriptFile(this.agy, thread);
    const info = file ? await stat(file) : null;
    return {
      at: Math.max(source.updated || 0, info?.mtimeMs || 0),
      small: !info || info.size <= 256 * 1024,
    };
  }
  async page(m, thread, cursor, limit) {
    if (!uuid(thread)) throw deny("请先关联原会话");
    if (m.agent !== "Claude Code") {
      const source = (await this.choices(m, thread)).find(
        (row) => row.id === thread,
      );
      if (!source) throw deny("原数据来源已变更");
      const page =
        m.agent === "Codex"
          ? codexPage(this.codex, thread, cursor, limit)
          : agyPage(this.agy, thread, cursor, limit);
      const updated =
        m.agent === "agy"
          ? Math.max(source.updated || 0, agyTranscriptMtime(this.agy, thread))
          : source.updated;
      return { ...page, sourceUpdated: updated };
    }
    const file = await claudeFile(this.claude, m.cwd, thread);
    const info = await stat(file);
    const tag = [info.ino, info.size, info.mtimeMs].join("/");
    let stored = this.cache.get(file);
    if (stored?.tag !== tag) {
      if (this.cache.size >= 6)
        this.cache.delete(this.cache.keys().next().value);
      stored = { tag, data: parseClaude(file, thread, m.cwd) };
      this.cache.set(file, stored);
    }
    const { turns, lastAssistant } = await stored.data;
    const end =
      cursor == null ? turns.length : turns.findIndex((t) => t.id === cursor);
    if (end < 0) throw deny("历史游标已失效");
    const start = Math.max(0, end - limit);
    const out = {
      sourceUpdated: info.mtimeMs,
      turns: turns.slice(start, end),
      cursor: start ? turns[start].id : null,
    };
    if (cursor == null && thread === m.registered) {
      const { registered, preview } = await observation(
        observerFile(this.state, m.pid, m.started, thread),
      );
      out.realtime = registered;
      if (preview && preview.baseline > lastAssistant && preview.text)
        out.preview = {
          id: preview.id,
          turn: preview.turn,
          text: preview.text,
        };
    }
    return out;
  }
}
