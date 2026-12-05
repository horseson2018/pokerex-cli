import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID, randomBytes } from "node:crypto";
import { writeFileSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { once } from "node:events";
import { WebSocketServer, WebSocket } from "ws";

const bindingMethods = new Set([
  "thread/start",
  "thread/resume",
  "thread/fork",
]);
const messageKey = (id) => typeof id + ":" + id;
const positiveMilliseconds = (value) =>
  Number.isFinite(value) && value >= 1 && value <= 8.64e15;
export function timestampMs(value) {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const number = Number(value);
  const ms = Number.isNaN(number)
    ? Date.parse(value)
    : number > 1e15
      ? number / 1000
      : number < 1e11
        ? number * 1000
        : number;
  return positiveMilliseconds(ms) ? Math.trunc(ms) : undefined;
}
function completedAt(turn) {
  for (const value of [turn.completedAtMs, turn.endedAt])
    if (positiveMilliseconds(value)) return value;
  return timestampMs(turn.completedAt);
}
const endedAtField = (status, value) =>
  !/^in_?progress$/i.test(status ?? "") && positiveMilliseconds(value)
    ? { endedAt: value }
    : {};

export class Run {
  constructor(cwd, dir, changed, recordDecision) {
    this.id = randomUUID();
    this.cwd = cwd;
    this.dir = dir;
    this.changed = changed;
    this.recordDecision = recordDecision;
    this.pending = new Map();
    this.desktop = new Map();
    this.mobile = new Map();
    this.requests = new Map();
    this.resolved = new Map();
    this.turns = new Map();
    this.thread = null;
    this.generation = 0;
    this.active = null;
    this.switching = false;
    this.closed = false;
    this.seq = 0;
  }
  async listen() {
    const token = randomBytes(32).toString("hex");
    this.ticket = join(this.dir, this.id + ".ticket");
    this.ws = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      maxPayload: 32 << 20,
      perMessageDeflate: false,
      verifyClient: ({ req }) =>
        !this.tui &&
        !this.closed &&
        req.headers.authorization === "Bearer " + token,
    });
    await once(this.ws, "listening");
    const address = "ws://127.0.0.1:" + this.ws.address().port;
    writeFileSync(
      this.ticket,
      JSON.stringify({ address, token, cwd: this.cwd }),
      { mode: 0o600, flag: "wx" },
    );
    this.ws.on("connection", (socket) => {
      if (this.tui) {
        socket.close();
        return;
      }
      this.tui = socket;
      const env = { ...process.env };
      for (const name of [
        "CODEX_THREAD_ID",
        "CODEX_SESSION_ID",
        "REX_BLOCK",
        "REX_SERVER",
      ])
        delete env[name];
      this.upstream = spawn("codex", ["app-server", "--stdio"], {
        cwd: this.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.upstream.stderr.resume();
      this.upstream.stdin.on("error", () => this.close());
      this.upstream.once("exit", () => this.close());
      this.upstream.once("error", () => this.close());
      const lines = createInterface({ input: this.upstream.stdout });
      lines.on("line", (line) => {
        try {
          this.fromServer(JSON.parse(line));
        } catch {
          this.close();
        }
      });
      socket.on("message", (bytes) => {
        try {
          this.fromTUI(JSON.parse(bytes));
        } catch {
          this.close();
        }
      });
      socket.on("error", () => this.close());
      socket.on("close", () => this.close());
    });
  }
  write(msg) {
    if (this.closed || !this.upstream?.stdin.writable)
      throw Error("运行已断开");
    this.upstream.stdin.write(JSON.stringify(msg) + "\n");
  }
  forward(msg) {
    if (this.tui?.readyState === WebSocket.OPEN)
      this.tui.send(JSON.stringify(msg));
  }
  fromTUI(m) {
    if (m.method && m.id != null) {
      const key = "t:" + ++this.seq;
      const source = m.params?.threadSource ?? "";
      const binds =
        bindingMethods.has(m.method) &&
        m.params?.ephemeral !== true &&
        !/title|metadata|subagent|internal/i.test(source);
      if (binds && process.env.PANEFERRY_LAB_TRACE)
        console.log(
          JSON.stringify({
            method: m.method,
            ephemeral: m.params?.ephemeral,
            source,
            startSource: m.params?.sessionStartSource,
          }),
        );
      this.desktop.set(key, { id: m.id, method: m.method, binds });
      if (binds) {
        this.switching = true;
        this.changed(this);
      }
      this.write({ ...m, id: key });
      return;
    }
    if (!m.method && m.id != null) {
      const key = messageKey(m.id);
      if (!this.pending.has(key)) return;
      this.write(m);
      this.resolve(key, m.result?.decision ?? "answered", "desktop");
      this.changed(this);
      return;
    }
    this.write(m);
  }
  fromServer(m) {
    if (!m.method && m.id != null) {
      const p = this.mobile.get(m.id);
      if (p) {
        this.mobile.delete(m.id);
        clearTimeout(p.timer);
        m.error ? p.reject(Error(m.error.message)) : p.resolve(m.result);
        return;
      }
      const d = this.desktop.get(m.id);
      if (!d) return;
      this.desktop.delete(m.id);
      if (d.binds) {
        this.switching = false;
        if (m.result?.thread?.id && !m.result.thread.ephemeral)
          this.bind(m.result.thread);
        else if (m.result?.thread?.ephemeral) {
          /* The TUI may create a private title thread. */
        } else {
          this.thread = null;
          this.requests.clear();
        }
        this.changed(this);
      }
      this.forward({ ...m, id: d.id });
      return;
    }
    const p = m.params ?? {};
    if (m.id != null && m.method) {
      const key = messageKey(m.id);
      this.pending.set(key, m.id);
      if (p.threadId === this.thread && !this.switching) {
        const q = presentRequest(m);
        if (q && m.method === "item/fileChange/requestApproval") {
          const changes = this.turns
            .get(p.turnId)
            ?.items.get(p.itemId)?.changes;
          if (changes?.length) q.text = changes.map((c) => c.path).join("\n");
          else q.choices = [];
        }
        if (q && !this.requests.has(key))
          this.requests.set(key, {
            ...q,
            id: randomUUID(),
            upstream: m.id,
            turn: p.turnId,
            item: p.itemId,
            at: Date.now(),
          });
      }
      this.forward(m);
      this.changed(this);
      return;
    }
    if (p.threadId === this.thread) {
      let completedTurn;
      if (m.method === "serverRequest/resolved") {
        const key = messageKey(p.requestId);
        this.resolve(key, "ended", "codex");
      }
      if (m.method === "thread/closed") {
        this.thread = null;
        this.requests.clear();
      }
      if (m.method === "turn/started") {
        this.active = p.turn.id;
        this.getTurn(p.turn.id);
      }
      if (m.method === "turn/completed") {
        if (this.active === p.turn.id) this.active = null;
        const t = this.getTurn(p.turn.id);
        if (p.turn.status === "completed" && t.status !== "completed")
          completedTurn = t.id;
        t.status = p.turn.status;
        t.error = p.turn.error?.message;
        t.endedAt = completedAt(p.turn) ?? t.endedAt ?? Date.now();
        for (const [k, q] of this.requests)
          if (q.turn === p.turn.id) this.requests.delete(k);
      }
      if (
        (m.method === "item/started" || m.method === "item/completed") &&
        p.item
      )
        this.getTurn(p.turnId).items.set(p.item.id, p.item);
      const deltaFields = {
        "item/agentMessage/delta": "text",
        "item/commandExecution/outputDelta": "aggregatedOutput",
        "item/fileChange/outputDelta": "output",
      };
      const field = deltaFields[m.method];
      if (field && p.itemId) {
        const items = this.getTurn(p.turnId).items;
        const item = items.get(p.itemId) ?? {
          id: p.itemId,
          type: "agentMessage",
        };
        item[field] = (item[field] ?? "") + p.delta;
        items.set(p.itemId, item);
      }
      if (m.method === "turn/diff/updated")
        this.getTurn(p.turnId).diff = p.diff;
      this.changed(this, completedTurn);
    }
    this.forward(m);
  }
  resolve(key, decision, by) {
    const q = this.requests.get(key);
    if (q) {
      const result = {
        request: q.id,
        decision,
        by,
        thread: this.thread,
      };
      this.resolved.set(q.id, result);
      this.recordDecision?.(this, result);
    }
    if (this.resolved.size > 512)
      this.resolved.delete(this.resolved.keys().next().value);
    this.pending.delete(key);
    this.requests.delete(key);
  }
  getTurn(id) {
    if (!this.turns.has(id)) this.turns.set(id, { id, items: new Map() });
    return this.turns.get(id);
  }
  bind(t) {
    if (this.thread !== t.id) {
      this.generation++;
      this.requests.clear();
      this.turns.clear();
      this.active = null;
    }
    this.thread = t.id;
    if (!t.turns?.length) return;
    // A populated thread/resume contains the thread's chronology. Events
    // observed after that snapshot may already form a newer tail.
    const restored = new Map();
    for (const turn of t.turns) {
      const record = this.getTurn(turn.id);
      record.status = turn.status;
      const endedAt = completedAt(turn);
      if (endedAt) record.endedAt = endedAt;
      if (
        (turn.itemsView ?? "full") === "full" &&
        turn.status !== "inProgress"
      ) {
        record.items = new Map(turn.items.map((item) => [item.id, item]));
      } else {
        // A summary or in-flight turn may omit intervening tool events or
        // contain earlier text for an item whose delta we already received.
        record.items = hydratePartialItems(record.items, turn.items);
      }
      if (turn.status === "inProgress") this.active = turn.id;
      restored.set(turn.id, record);
    }
    for (const [id, turn] of this.turns) {
      if (!restored.has(id)) restored.set(id, turn);
    }
    this.turns = restored;
  }
  rpc(method, params) {
    return new Promise((resolve, reject) => {
      const id = "p:" + ++this.seq;
      const timer = setTimeout(() => {
        this.mobile.delete(id);
        reject(Error("上游回执未知"));
      }, 12000);
      this.mobile.set(id, { resolve, reject, timer });
      try {
        this.write({ id, method, params });
      } catch (e) {
        clearTimeout(timer);
        this.mobile.delete(id);
        reject(e);
      }
    });
  }
  check(target) {
    if (
      this.closed ||
      this.switching ||
      !this.thread ||
      target.run !== this.id ||
      target.thread !== this.thread
    )
      throw Error("活动运行已变更");
  }
  async older(target) {
    this.check(target);
    const page = await this.rpc("thread/turns/list", {
      threadId: target.thread,
      cursor: target.cursor ?? null,
      sortDirection: "desc",
      limit: 15,
      itemsView: "full",
    });
    this.check(target);
    // The cursor walks backwards. Only turn order is descending; items within
    // each turn are already in display order.
    return {
      cursor: page.nextCursor,
      turns: page.data.toReversed().map((turn) => ({
        id: turn.id,
        status: turn.status,
        error: turn.error?.message,
        items: turn.items.map(projectItem),
        ...endedAtField(
          turn.id === this.active ? "inProgress" : turn.status,
          completedAt(turn) ?? this.turns.get(turn.id)?.endedAt,
        ),
      })),
    };
  }
  async action(kind, a) {
    this.check(a);
    if (kind === "send") {
      const input = (a.imagePaths ?? []).map((path) => ({
        type: "localImage",
        path,
      }));
      const text = a.text ?? "";
      if (
        typeof text !== "string" ||
        text.length > 64000 ||
        (!input.length && !text.trim())
      )
        throw Object.assign(Error("消息为空或过长"), { definite: true });
      if (text.trim()) input.push({ type: "text", text, text_elements: [] });
      if (this.active) {
        if (a.turn !== this.active) throw Error("轮次已变更，草稿已保留");
        return await this.rpc("turn/steer", {
          threadId: this.thread,
          expectedTurnId: this.active,
          input,
          clientUserMessageId: a.op,
        });
      }
      if (a.turn) throw Error("轮次已结束");
      const res = await this.rpc("turn/start", {
        threadId: this.thread,
        input,
        clientUserMessageId: a.op,
      });
      return { turn: res.turn.id };
    }
    if (kind === "interrupt") {
      if (!a.turn || a.turn !== this.active) throw Error("轮次已结束");
      return this.rpc("turn/interrupt", {
        threadId: this.thread,
        turnId: a.turn,
      });
    }
    const pair = [...this.requests].find(([, q]) => q.id === a.request);
    if (!pair) {
      const record = this.resolved.get(a.request);
      if (record?.thread === this.thread)
        return { ...record, alreadyResolved: true };
      throw Object.assign(Error("请求已处理或已过期"), { definite: true });
    }
    const [key, q] = pair;
    let result;
    if (q.questions) {
      const answers = {};
      for (const question of q.questions) {
        const value = a.answers?.[question.id];
        if (
          !value ||
          (!question.isOther &&
            !question.options?.some((o) => o.label === value))
        )
          throw Error("答案与请求不匹配");
        answers[question.id] = { answers: [value] };
      }
      result = { answers };
    } else {
      if (!q.choices.includes(a.decision)) throw Error("无效审批决定");
      result = { decision: a.decision };
    }
    this.write({ id: q.upstream, result });
    this.resolve(key, a.decision ?? "answered", "phone");
    this.changed(this);
    return { request: q.id, decision: a.decision ?? "answered" };
  }
  summary() {
    return {
      run: this.id,
      thread: this.thread,
      active: this.active,
      writable: !!this.thread && !this.switching && !this.closed,
      requests: [...this.requests.values()].map(({ upstream, ...q }) => q),
    };
  }
  snapshot() {
    return {
      ...this.summary(),
      turns: [...this.turns.values()]
        .slice(-80)
        .map(({ endedAt, ...turn }) => ({
          ...turn,
          items: [...turn.items.values()].map(projectItem),
          ...endedAtField(turn.id === this.active ? "inProgress" : turn.status, endedAt),
        })),
    };
  }
  close() {
    if (this.closed) return;
    this.generation++;
    this.closed = true;
    this.requests.clear();
    this.pending.clear();
    this.tui?.terminate();
    this.ws?.close();
    this.upstream?.kill();
    try {
      unlinkSync(this.ticket);
    } catch {}
    for (const p of this.mobile.values()) {
      clearTimeout(p.timer);
      p.reject(Error("上游连接中断，结果未知"));
    }
    this.mobile.clear();
    this.changed(this);
  }
}
// Keep observed items and their streamed payloads. Insert a missing persisted
// prefix before its next known item, or append the remaining new tail.
function hydratePartialItems(observed, incoming) {
  const result = new Map();
  const additions = new Map();
  let pending = [];
  for (const item of incoming) {
    if (!observed.has(item.id)) pending.push(item);
    else if (pending.length) {
      additions.set(item.id, pending);
      pending = [];
    }
  }
  if (!pending.length && !additions.size) return observed;
  for (const [id, item] of observed) {
    for (const prior of additions.get(id) ?? []) result.set(prior.id, prior);
    result.set(id, item);
  }
  for (const item of pending) result.set(item.id, item);
  return result;
}
function presentRequest(m) {
  const p = m.params;
  if (
    m.method === "item/tool/requestUserInput" &&
    p.questions?.length &&
    p.questions.every((q) => !q.isSecret)
  )
    return {
      title: "需要回答",
      text: p.questions.map((q) => q.question).join("\n"),
      questions: p.questions,
      choices: [],
    };
  if (
    ![
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
    ].includes(m.method)
  )
    return null;
  if (p.networkApprovalContext || p.additionalPermissions || p.grantRoot)
    return null;
  const command = p.command ?? "";
  if (m.method.includes("commandExecution") && !command) return null;
  const choices = (p.availableDecisions ?? ["accept", "decline"]).filter(
    (v) => v === "accept" || v === "decline" || v === "cancel",
  );
  return {
    title: m.method.includes("fileChange")
      ? "文件改动需要批准"
      : "命令需要批准",
    text: command || p.reason || "请核对当前文件改动",
    choices,
  };
}
function userMessageText(item) {
  const parts = item.text ? [item.text] : [];
  for (const part of item.content) {
    if (part.type === "localImage" || part.type === "image") {
      let path = part.path || part.name;
      if (
        !path &&
        typeof part.url === "string" &&
        !part.url.startsWith("data:")
      ) {
        const url = URL.parse(part.url, "file:///");
        if (["file:", "https:", "http:"].includes(url?.protocol))
          path = url.pathname;
      }
      const name = typeof path === "string" ? basename(path) : "";
      parts.push(name ? "[图片] " + name : "[图片]");
    } else if (!item.text && part.text) parts.push(part.text);
  }
  return parts.join("\n");
}
function userMessageMedia(item) {
  if (!Array.isArray(item.content)) return [];
  const media = [];
  for (const part of item.content) {
    if (part.type !== "localImage" && part.type !== "image") continue;
    let path = part.path || "";
    if (!path && typeof part.url === "string" && part.url.startsWith("file://")) {
      try {
        path = new URL(part.url).pathname;
      } catch {}
    }
    if (path) media.push({ path, name: basename(path) || part.name || "image.png" });
  }
  return media;
}
export function projectItem(i) {
  if (i.type === "imageGeneration") {
    const savedPath = typeof i.savedPath === "string" ? i.savedPath : "";
    const prompt = typeof i.revisedPrompt === "string" ? i.revisedPrompt : "";
    const failure =
      typeof i.failure === "string"
        ? i.failure
        : i.failure?.message ?? "";
    return {
      id: i.id,
      type: "imageGeneration",
      text: prompt,
      output: failure,
      status: i.status,
      files: [],
      _media: [
        {
          path: savedPath,
          name: savedPath ? basename(savedPath) : "generated.png",
          status: i.status,
          prompt,
          transparent: i.transparentBackground === true,
          codexItemId: i.id,
        },
      ],
    };
  }
  if (i.type === "imageView") {
    const path = typeof i.path === "string" ? i.path : "";
    return {
      id: i.id,
      type: "imageView",
      text: path ? basename(path) : "",
      output: path,
      status: i.status,
      files: [],
      ...(path ? { _media: [{ path, name: basename(path) }] } : {}),
    };
  }
  const text =
    i.type === "userMessage" && Array.isArray(i.content)
      ? userMessageText(i)
      : (i.text ??
        i.command ??
        i.content?.map?.((c) => c.text ?? "").join("\n") ??
        i.name ??
        "");
  const media = i.type === "userMessage" ? userMessageMedia(i) : [];
  return {
    id: i.id,
    type: i.type,
    ...(i.type === "userMessage" &&
      typeof i.clientUserMessageId === "string" && {
        clientUserMessageId: i.clientUserMessageId,
      }),
    text,
    output: i.aggregatedOutput ?? i.output ?? "",
    exitCode: i.exitCode,
    status: i.status,
    files: i.changes?.map((c) => ({ path: c.path, diff: c.diff ?? "" })) ?? [],
    ...(media.length ? { _media: media } : {}),
  };
}
