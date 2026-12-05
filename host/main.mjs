import https from "node:https";
import http from "node:http";
import tls from "node:tls";
import { spawn } from "node:child_process";
import { randomUUID, randomBytes, X509Certificate } from "node:crypto";
import {
  readFileSync,
  existsSync,
  mkdirSync,
  chmodSync,
  unlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir, hostname, networkInterfaces } from "node:os";
import { join, basename } from "node:path";
import { credentials, peer, hexHash, invitation } from "./security.mjs";
import { Store } from "./store.mjs";
import { notifyRelay } from "./push.mjs";
import { lockState } from "./lock.mjs";
import {
  Rex,
  graphicsForFrame,
  mapDiscovery,
  resolvePaneName,
  resolveTabName,
} from "./rex.mjs";
import { Run } from "./codex.mjs";
import { resolveAttachments, saveAttachment, terminalAttachmentLine } from "./attachments.mjs";
import { ManualAgents } from "./manual-agents.mjs";
import { CatalogPulses, chatPulse, terminalPulse } from "./pulse.mjs";
import { TerminalViewports } from "./viewport.mjs";
import { PaneHub } from "./pane-hub.mjs";
import { ptyAnswer, ptyInterrupt, ptySend } from "./pty-chat.mjs";
import { handleDockRpc } from "./pane-dock.mjs";
import { handleRexLayoutRpc } from "./rex-layout.mjs";
import { MediaRegistry, extractLocalImagePaths } from "./media.mjs";
import { anchorTerminalImages } from "./terminal-images.mjs";

process.umask(0o077);
const cfg = JSON.parse(readFileSync(process.argv[2], "utf8"));
const dir =
  cfg.state ?? join(homedir(), "Library", "Application Support", "PaneFerry");
mkdirSync(dir, { recursive: true, mode: 0o700 });
lockState(dir);
const identity = credentials(dir, cfg.lab === true),
  store = new Store(join(dir, "state.sqlite")),
  mac = store.installID();
const rex = new Rex(cfg.rex),
  projects = Object.fromEntries(
    (cfg.projects ?? []).map((p) => {
      const path = realpathSync(p);
      return [hexHash(path).slice(0, 24), path];
    }),
  );
const manual = new ManualAgents(store, dir);
const media = new MediaRegistry({
  cacheDir: join(dir, "media-cache"),
  codexRoot: manual.codex,
});
const viewports = new TerminalViewports(rex.server);
const paneHub = new PaneHub(rex);
const mediaRoots = () => [manual.codex, join(dir, "attachments")];

function hydrateTurnsMedia(deviceId, turns, cwd, threadId) {
  if (!Array.isArray(turns) || !turns.length) return turns;
  const roots = mediaRoots();
  return turns.map((turn) => {
    const generatedIds = new Set();
    const items = (turn.items ?? []).map((item) => {
      const { _media, ...rest } = item;
      const images = [];
      const imageLinks = {};
      const seenItemIds = new Set();
      const pushImage = (ref) => {
        if (!ref) return;
        if (ref.sourcePath) imageLinks[ref.sourcePath] = ref;
        if (seenItemIds.has(ref.id)) return;
        seenItemIds.add(ref.id);
        images.push(ref);
      };
      if (Array.isArray(_media)) {
        for (const m of _media) {
          const ref = media.registerPath(deviceId, m.path, {
            name: m.name,
            status: m.status,
            prompt: m.prompt,
            transparent: m.transparent,
            itemId: m.codexItemId || item.id,
            codexFallback:
              m.codexItemId && threadId
                ? { thread: threadId, itemId: m.codexItemId }
                : undefined,
          });
          if (ref) {
            pushImage(ref);
            if (item.type === "imageGeneration") generatedIds.add(ref.id);
          }
        }
      }
      if (
        (item.type === "agentMessage" || item.type === "历史索引 · Agent") &&
        typeof item.text === "string" &&
        item.text
      ) {
        for (const found of extractLocalImagePaths(item.text, cwd, roots)) {
          const ref = media.registerPath(deviceId, found.path, {
            name: found.name,
            sourcePath: found.sourcePath,
          });
          if (!ref) continue;
          imageLinks[found.sourcePath] = ref;
          if (!generatedIds.has(ref.id) && !seenItemIds.has(ref.id)) {
            seenItemIds.add(ref.id);
            images.push(ref);
          }
        }
      }
      return {
        ...rest,
        ...(images.length ? { images } : {}),
        ...(Object.keys(imageLinks).length ? { imageLinks } : {}),
      };
    });
    return { ...turn, items };
  });
}

function hydrateDetailMedia(deviceId, detail, cwd) {
  if (!detail || !Array.isArray(detail.turns)) return detail;
  return {
    ...detail,
    turns: hydrateTurnsMedia(deviceId, detail.turns, cwd, detail.thread),
  };
}

function attachScreenImages(deviceId, rawFrame, turns, cwd) {
  const placements = anchorTerminalImages({
    frame: rawFrame,
    vtGraphics: graphicsForFrame(rawFrame),
    turns: turns ?? [],
    cwd,
    allowedRoots: mediaRoots(),
    deviceId,
    media,
  });
  return placements.length ? { ...rawFrame, images: placements } : rawFrame;
}
const catalogPulses = new CatalogPulses();
const observedChats = new Map();
const pulseKey = (s, b) => JSON.stringify([s, b.id, b.stamp, b.run, b.thread]);
const manualTargets = new Map();
const samples = new Map(),
  generations = new Map();
const runs = new Map(),
  byBlock = new Map(),
  leases = new Map(),
  pairings = new Map(),
  clients = new Set(),
  pipes = new Set();
const startedAt = Date.now();
let metrics = { catalogs: 0, targetChecks: 0, screens: 0, keys: 0 };
let settings = store.get("remote", {
    enabled: !!cfg.remote,
    remote: cfg.remote,
  }),
  invite = null,
  discovery,
  inventoryCache,
  inventoryPromise,
  invalidated = 0,
  flushTimer;
const localIP =
  Object.values(networkInterfaces())
    .flat()
    .find((a) => a.family === "IPv4" && !a.internal)?.address ?? "127.0.0.1";
const endpoint = () =>
  cfg.url ??
  "https://" +
    (cfg.bind === "127.0.0.1" ? "127.0.0.1" : localIP) +
    ":" +
    server.address().port;
const fail = (message) => Object.assign(Error(message), { definite: true });
const safeString = (v, max) =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max;
function validPair(p) {
  return p && p.expires > Date.now();
}
function own(req) {
  const id = peer(req);
  if (!id || !store.device(id)) throw fail("设备未配对或已撤销");
  return id;
}
async function input(req) {
  let size = 0;
  const parts = [];
  for await (const part of req) {
    size += part.length;
    if (size > 6 * 1024 * 1024) throw fail("请求过大");
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString() || "{}");
}
function send(res, status, data) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
}
function updated(run, completedTurn) {
  invalidated++;
  if (run.target?.block) paneHub.notify(run.target.block);
  if (run.lastGeneration !== run.generation) {
    inventoryCache = null;
    if (run.target) samples.delete(run.target.session + "|" + run.target.block);
    run.lastGeneration = run.generation;
  }
  if (!flushTimer)
    flushTimer = setTimeout(() => {
      flushTimer = null;
      for (const [block, r] of byBlock) {
        if (r.target) store.saveRun(r.target, r);
      }
    }, 120);
  if (!run.target || !run.thread || run.closed || run.switching) return;
  if (completedTurn)
    recordSignal("complete:" + run.thread + ":" + completedTurn, run.target, {
      status: "completed",
      turn: completedTurn,
      thread: run.thread,
      run: run.id,
    });
  for (const q of run.requests.values())
    recordSignal("req:" + q.id, run.target, {
      request: q.id,
      thread: run.thread,
      run: run.id,
    });
  for (const t of run.turns.values())
    if (t.status === "failed")
      recordSignal("fail:" + run.id + ":" + t.id, run.target, {
        turn: t.id,
        thread: run.thread,
        run: run.id,
      });
}
function recordSignal(key, t, data) {
  store.db.exec("begin immediate");
  try {
    if (store.signal(key, t.session, t.block, data)) {
      for (const { device } of store.db
        .prepare("select device from watches where session=?")
        .all(t.session)) {
        const event = hexHash(device + key);
        store.set("push:" + device + ":" + event, {
          session: t.session,
          block: t.block,
          ...data,
        });
        if (settings.enabled)
          store.db
            .prepare("insert or ignore into outbox values(?,?,?)")
            .run(event, device, Date.now());
      }
    }
    store.db.exec("commit");
  } catch (error) {
    store.db.exec("rollback");
    throw error;
  }
}
function rememberDecision(run, result) {
  if (!run.target || !result.thread) return;
  store.set("decision:" + result.request, {
    run: run.id,
    thread: result.thread,
    block: run.target.block,
    session: run.target.session,
    decision: typeof result.decision === "string" ? result.decision : "ended",
  });
}
function signalSource(target) {
  if (target?.run && target.thread && (target.request || target.turn))
    return "codex";
  if (
    target?.stamp &&
    target.activity &&
    ["blocked", "failed"].includes(target.state)
  )
    return "rex";
  return null;
}
let delivering = false;
async function drainNotifications() {
  if (delivering || !settings.enabled || !settings.remote) return;
  delivering = true;
  try {
    for (const row of store.db
      .prepare("select * from outbox order by at limit 16")
      .all()) {
      const token = store.get("apns:" + row.device);
      const target = store.get("push:" + row.device + ":" + row.event);
      if (
        token &&
        store.device(row.device) &&
        signalSource(target) &&
        store.db
          .prepare("select 1 from watches where device=? and session=?")
          .get(row.device, target.session)
      )
        await notifyRelay(settings.remote, {
          event: row.event,
          token,
          completed: target.status === "completed",
        });
      store.db.prepare("delete from outbox where event=?").run(row.event);
    }
  } finally {
    delivering = false;
  }
}
// Only the foreground reporter can describe an ordinary terminal. Managed runs
// publish requests and failed turns from the bound App Server instead of Rex OSC.
function terminalReport(target, records, pid) {
  const run = byBlock.get(target.block);
  if (!pid || (run && !run.closed)) return null;
  const owned = (records ?? []).filter(
    (r) => r.owner?.pid === pid && r.updated_at,
  );
  const visible = owned.filter((r) => {
    if ((r.effective_app ?? r.app)?.toLowerCase() !== "codex") return true;
    return !store.db
      .prepare("select 1 from bindings where block=? and session=?")
      .get(target.block, target.session);
  });
  return visible.find((r) => r.state === "blocked") ?? visible.at(-1);
}
function terminalObservation(stamp, record) {
  if (!record || !["blocked", "error", "failed"].includes(record.state))
    return null;
  return {
    stamp,
    state: record.state === "error" ? "failed" : record.state,
    activity: record.updated_at,
    reporter: record.effective_app ?? record.app ?? "",
  };
}
function sameObservation(a, b) {
  return (
    b &&
    a.stamp === b.stamp &&
    a.state === b.state &&
    a.activity === b.activity &&
    a.reporter === b.reporter
  );
}
async function inventory(force = false) {
  if (!force && inventoryCache && Date.now() - inventoryCache.time < 1250)
    return inventoryCache;
  if (inventoryPromise) return inventoryPromise;
  inventoryPromise = (async () => {
    metrics.catalogs++;
    const st = await rex.json("api", "call", "server.status", "{}"),
      sessions = await rex.list();
    const blocks = sessions.flatMap((s) => s.blocks.map((b) => ({ s, b })));
    await mapDiscovery(blocks, async ({ s, b }) => {
      b.local = b.host === st.host_id;
      if (!b.local) return;
      const target = { session: s.id, block: b.id };
      const [status, proc, titleInfo] = await Promise.all([
        rex.call(target, "program_status").catch(() => ({ records: [] })),
        rex.call(target, "process").catch(() => ({})),
        rex.call(target, "title").catch(() => ({})),
      ]);
      b.stamp = await observeTarget(st.instance_id, s.id, b.id, proc);
      b.process = proc.foreground?.pid ?? 0;
      b.project = basename(proc.foreground?.cwd ?? proc.child?.cwd ?? "");
      b.name = resolvePaneName({
        label: b.name,
        title: titleInfo?.title,
        foreground: proc.foreground?.name,
        project: b.project,
      });
      const state = terminalReport(target, status.records, b.process);
      const observation = terminalObservation(b.stamp, state);
      b.signal = observation?.state ?? state?.state ?? "";
      b.activity = state?.updated_at ?? "";
      if (observation) {
        const key = "rex:" + hexHash(JSON.stringify([s.id, b.id, observation]));
        recordSignal(key, target, observation);
      }
    });
    for (const s of sessions) {
      const byWindow = new Map();
      for (const b of s.blocks) {
        const list = byWindow.get(b.window) ?? [];
        list.push(b);
        byWindow.set(b.window, list);
      }
      for (const group of byWindow.values()) {
        const tabName = resolveTabName(group[0]?.tab, group);
        for (const b of group) {
          b.tab = tabName;
          delete b.focused;
        }
      }
    }
    return (inventoryCache = {
      time: Date.now(),
      instance: st.instance_id,
      sessions,
    });
  })().finally(() => {
    inventoryPromise = null;
  });
  return inventoryPromise;
}
async function observeTarget(instance, session, block, proc) {
  const owned = byBlock.get(block);
  const m =
    owned && !owned.closed
      ? null
      : await manual.identity(proc.foreground).catch(() => null);
  const stamp = stampFor(instance, block, proc, m);
  if (m) {
    const binding = manual.binding(m, session, block, instance, stamp);
    if (binding.association === "chosen" || binding.association === "screen")
      await manual.checkChoice(m, binding.run);
    manualTargets.set(block, { stamp, m });
  } else manualTargets.delete(block);
  return stamp;
}
function stampFor(instance, block, proc, manualIdentity) {
  const front = proc.foreground,
    child = proc.child,
    r = byBlock.get(block);
  const value = [
    instance,
    child?.pid,
    front?.pid,
    front?.path,
    front?.name,
    manualIdentity?.birth,
    manualIdentity?.registered,
    r?.id,
    r?.generation,
    r?.closed,
  ].join("|");
  const last = generations.get(block);
  if (last?.value !== value)
    generations.set(block, { value, serial: (last?.serial ?? 0) + 1 });
  return hexHash(value + "|" + generations.get(block).serial).slice(0, 32);
}
async function locate(a, write = false, fresh = false) {
  const key = a.session + "|" + a.block,
    cached = samples.get(key);
  if (!write && !fresh && cached && Date.now() - cached.at < 700) return cached;
  metrics.targetChecks++;
  const [state, view, proc] = await Promise.all([
    rex.json("api", "call", "server.status", "{}"),
    rex.json("block", "inspect", "-s", a.session, a.block, "--json"),
    rex.call(a, "process"),
  ]);
  if (
    view.session_id !== a.session ||
    view.block.block_id !== a.block ||
    view.block.host_id !== state.host_id ||
    view.block.creator_name !== "com.superlogical.terminal"
  )
    throw fail("窗格已关闭或已迁移");
  const stamp = await observeTarget(
    state.instance_id,
    a.session,
    a.block,
    proc,
  );
  const result = {
    session: { id: a.session },
    block: {
      id: a.block,
      stamp,
      process: proc.foreground?.pid ?? 0,
      local: true,
    },
    cwd: proc.foreground?.cwd ?? proc.child?.cwd ?? "",
    instance: state.instance_id,
    stamp,
    at: Date.now(),
  };
  if (write && (!proc.foreground?.pid || a.stamp !== stamp))
    throw fail("窗格前台运行已变更");
  samples.set(key, result);
  return result;
}
function capability(s, b, instance) {
  const r = byBlock.get(b.id),
    h = store.binding(b.id);
  const active = r && !r.closed && r.target?.instance === instance ? r : null;
  const history =
    h && h.session === s.id && ((!b.process && !active) || active?.id === h.run)
      ? h
      : null;
  const observation = manualTargets.get(b.id);
  if (!active && observation?.stamp === b.stamp)
    return {
      ...b,
      ...manual.binding(observation.m, s.id, b.id, instance, b.stamp),
      active: "",
      requests: [],
    };
  return {
    ...b,
    stamp: b.stamp,
    agent: active ? "Codex" : undefined,
    mode: active?.summary().writable
      ? "live"
      : history
      ? "history"
      : "terminal",
    run: active?.id ?? history?.run ?? "",
    thread: active?.thread ?? history?.thread ?? "",
    active: active?.active ?? "",
    requests: active?.summary().requests ?? [],
  };
}
function catalogBlock(session, b, keys) {
  if (!b.local) return b;
  const key = pulseKey(session, b);
  keys.add(key);
  const activity = Date.parse(b.activity) || 0;
  const saved = b.thread && !b.manual && store.get("pulse:" + b.id);
  let pulse =
    saved?.run === b.run && saved?.thread === b.thread ? saved : undefined;
  if (!pulse && b.mode !== "live") {
    const m = manualTargets.get(b.id)?.m;
    pulse = catalogPulses.get(key, async (last) => {
      if (b.mode === "history" && !b.manual) {
        if (last?.item) return last;
        // Old bindings predate persisted previews. Read a bounded snapshot once.
        const legacy = store.db
          .prepare(
            "select history from bindings where block=? and thread=? and length(history)<=1048576",
          )
          .get(b.id, b.thread);
        const sample =
          legacy && chatPulse({ turns: JSON.parse(legacy.history) });
        if (sample) return sample;
      }
      const source =
        m &&
        b.thread &&
        (await manual.catalogSource(m, b.thread).catch(() => null));
      const at = source?.at || 0;
      const observed = observedChats.get(key);
      if (observed && observed.sourceAt === at) return observed;
      if (at && last?.sourceAt === at) return last;
      if (source?.small) {
        const chat = await manual.page(m, b.thread, null, 2).catch(() => null);
        const summary = chatPulse(chat);
        if (summary) return { ...summary, updatedAt: at, sourceAt: at };
      }
      const preview = terminalPulse(
        await rex.previewTail({ session, block: b.id }),
      );
      return { preview, updatedAt: Math.max(activity, at) };
    });
    const recent = observedChats.get(key);
    if (recent && (!pulse || recent.updatedAt >= pulse.updatedAt))
      pulse = recent;
  }
  if (pulse?.preview) b.preview = pulse.preview;
  const updatedAt = Math.max(activity, pulse?.updatedAt || 0);
  if (updatedAt) b.updatedAt = updatedAt;
  return b;
}
function catalogSessions(root, device) {
  const keys = new Set();
  const sessions = root.sessions.map((s) => ({
    ...s,
    watching: !!store.db
      .prepare("select 1 from watches where session=? and device=?")
      .get(s.id, device),
    blocks: s.blocks.map((block) =>
      catalogBlock(s.id, capability(s, block, root.instance), keys),
    ),
  }));
  catalogPulses.retain(keys);
  for (const key of observedChats.keys())
    if (!keys.has(key)) observedChats.delete(key);
  return sessions;
}
async function currentObservation(target, located) {
  const { records } = await rex.call(target, "program_status");
  const report = terminalReport(target, records, located.block.process);
  return terminalObservation(located.stamp, report);
}
async function openEvent(device, event) {
  const target = store.get("push:" + device + ":" + event);
  if (!target) return {};
  const expired = { disposition: "expired", session: target.session };
  const source = signalSource(target);
  if (source === "codex") {
    if (target.status === "completed") {
      try {
        const { session, block, instance } = await locate(target, false, true);
        const pane = capability(session, block, instance);
        if (pane.run === target.run && pane.thread === target.thread)
          return { ...target, disposition: "completed" };
      } catch {}
      return expired;
    }
    const run = byBlock.get(target.block);
    if (target.request) {
      const result = store.get("decision:" + target.request);
      if (
        result?.thread === target.thread &&
        result.run === target.run &&
        result.session === target.session &&
        result.block === target.block
      )
        return {
          ...target,
          disposition: "resolved",
          decision: result.decision,
        };
    }
    if (!run || run.id !== target.run || run.target?.session !== target.session)
      return expired;
    if (run.closed || run.switching || run.thread !== target.thread)
      return expired;
    if (target.request) {
      const item = run.summary().requests.find((q) => q.id === target.request);
      return item ? { ...target, disposition: "request", item } : expired;
    }
    const turn = run.turns.get(target.turn);
    return turn?.status === "failed"
      ? { ...target, disposition: "failed", message: turn.error }
      : expired;
  }
  // Legacy unscoped events have no stamp or activity. Never infer their target
  // from the current pane, even if the same pane is waiting again.
  if (source !== "rex") return expired;
  try {
    const located = await locate(target, false, true);
    if (sameObservation(target, await currentObservation(target, located)))
      return { ...target, disposition: "terminal" };
  } catch {}
  return expired;
}
async function api(id, a) {
  if (a.kind === "connect") {
    const lease = randomUUID();
    viewports.clear(id);
    leases.set(id, lease);
    return {
      mac,
      lease,
      terminalViewport: true,
      name: cfg.name ?? hostname(),
      remote: settings.enabled ? settings.remote?.url ?? "" : "",
    };
  }
  if (!a.lease || leases.get(id) !== a.lease)
    throw fail("连接代数已过期，请重新同步");
  if (a.kind === "terminalViewport" && a.size === null) {
    viewports.update(id, a, a.seq, null);
    return {};
  }
  if (a.kind === "receipt") return store.receipt(id, a.op);
  if (a.kind === "openEvent") return openEvent(id, a.event);
  if (a.kind === "registerPush") {
    if (!/^[0-9a-f]{32,256}$/.test(a.token)) throw fail("通知令牌无效");
    store.set("apns:" + id, a.token);
    return {};
  }
  if (a.kind === "watch") {
    if (a.enabled)
      store.db
        .prepare("insert or ignore into watches values(?,?)")
        .run(id, a.session);
    else
      store.db
        .prepare("delete from watches where device=? and session=?")
        .run(id, a.session);
    return {};
  }
  if (a.kind === "catalog") {
    const root = await inventory();
    return {
      mac,
      name: cfg.name ?? hostname(),
      revision: invalidated,
      projects: Object.entries(projects).map(([id, p]) => ({
        id,
        name: basename(p),
      })),
      sessions: catalogSessions(root, id),
    };
  }
  if (a.kind === "rexSlashCommands")
    return handleRexLayoutRpc(a.kind, a, rex);
  if (a.kind === "readMedia")
    return media.read(id, a.mediaId, a.variant ?? "thumb");
  if (a.kind === "uploadImage" || a.kind === "uploadFile") {
    const { lease, data, ...fields } = a;
    if (typeof data !== "string") throw fail("图片 Base64 无效");
    const business = { ...fields, data: hexHash(data) };
    return store.once(id, a.op, business, () => paneAction(id, a));
  }
  if (
    [
      "create",
      "rename",
      "rexCloseSession",
      "rexCloseWindow",
      "rexClosePane",
      "send",
      "interrupt",
      "answer",
      "associate",
      "ptySend",
      "ptyInterrupt",
      "ptyAnswer",
      "dockGitAction",
    ].includes(a.kind)
  ) {
    const { lease, ...business } = a;
    const previous = store.replay(id, a.op, business);
    if (previous) return previous;
  }
  if (a.kind === "create" || a.kind === "rename") return changeSession(id, a);
  if (["rexCloseSession", "rexCloseWindow", "rexClosePane"].includes(a.kind))
    return closeRexTarget(id, a);
  return paneAction(id, a);
}
async function closeRexTarget(id, a) {
  const { lease, ...business } = a;
  return store.once(id, a.op, business, async () => {
    if (
      typeof a.session !== "string" ||
      !/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(a.session)
    )
      throw fail("会话标识无效");
    let view;
    try {
      view = await rex.json("session", "inspect", "--json", "--", a.session);
    } catch {
      throw fail("会话已关闭");
    }
    if (view.session_id !== a.session) throw fail("会话已关闭");
    const windows = view.windows ?? [];
    const windowBlocks = (w) =>
      (w.layers ?? []).flatMap((layer) =>
        (layer.blocks ?? []).map((b) => b.block_id).filter(Boolean),
      );
    let affected = [];
    if (a.kind === "rexCloseSession") {
      affected = windows.flatMap(windowBlocks);
    } else if (a.kind === "rexCloseWindow") {
      if (
        typeof a.window !== "string" ||
        !/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(a.window)
      )
        throw fail("标签页标识无效");
      const targetWindow = windows.find((w) => w.window_id === a.window);
      if (!targetWindow) throw fail("标签页已关闭");
      affected = windowBlocks(targetWindow);
    } else {
      if (
        typeof a.block !== "string" ||
        !/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(a.block)
      )
        throw fail("窗格标识无效");
      const allBlocks = windows.flatMap(windowBlocks);
      if (!allBlocks.includes(a.block)) throw fail("窗格已关闭");
      affected = [a.block];
    }
    const result = await handleRexLayoutRpc(a.kind, a, rex);
    inventoryCache = null;
    if (a.kind === "rexCloseSession")
      store.db.prepare("delete from watches where session=?").run(a.session);
    for (const bid of affected) paneHub.notify(bid);
    return result;
  });
}
async function changeSession(id, a) {
  const { lease, ...business } = a;
  return store.once(id, a.op, business, async () => {
    if (!safeString(a.name, 100) || a.name.startsWith("-"))
      throw fail("会话名无效");
    if (a.kind === "rename") {
      const inv = await inventory(true);
      if (!inv.sessions.some((s) => s.id === a.session))
        throw fail("会话已关闭");
      await rex.raw("session", "rename", a.session, a.name);
      inventoryCache = null;
      return { session: a.session };
    }
    const cwd = projects[a.project];
    if (!cwd || realpathSync(cwd) !== cwd || !statSync(cwd).isDirectory())
      throw fail("项目已不可用");
    let run;
    if (a.codex) {
      run = new Run(cwd, dir, updated, rememberDecision);
      await run.listen();
      runs.set(run.id, run);
    }
    try {
      const instance = run
        ? (await rex.json("api", "call", "server.status", "{}")).instance_id
        : null;
      const target = await rex.create(a.name, cwd, run);
      inventoryCache = null;
      if (run) {
        run.target = { ...target, instance };
        byBlock.set(target.block, run);
        updated(run);
      }
      return { ...target, run: run?.id ?? "" };
    } catch (e) {
      run?.close();
      throw e;
    }
  });
}
const DOCK_KINDS = new Set([
  "dockStatus",
  "dockDiff",
  "dockGitAction",
  "dockFiles",
  "dockFileRead",
  "dockPrStatus",
]);
const REX_LAYOUT_KINDS = new Set([
  "rexFocusMac",
  "rexNewWindow",
  "rexSplitPane",
  "rexZoomPane",
]);
async function rexLayoutAction(a, cwd, block = a.block, firstPane = false) {
  const result = await handleRexLayoutRpc(a.kind, { ...a, cwd }, rex, firstPane);
  if (a.kind === "rexNewWindow" || a.kind === "rexSplitPane")
    inventoryCache = null;
  if (block) paneHub.notify(block);
  return result;
}
async function paneAction(id, a) {
  if (
    (a.kind === "rexNewWindow" || a.kind === "rexSplitPane") &&
    a.block === undefined &&
    !a.event
  ) {
    const [view, state] = await Promise.all([
      rex.json("session", "inspect", "--json", "--", a.session),
      rex.json("api", "call", "server.status", "{}"),
    ]);
    if (view.session_id !== a.session) throw fail("会话已关闭");
    const panes = (view.windows ?? []).flatMap((w) =>
      (w.layers ?? []).flatMap((layer) =>
        (layer.blocks ?? []).filter((b) => b.creator_name === "com.superlogical.terminal"),
      ),
    );
    // An empty session needs a window before it can split an existing pane.
    const firstPane = a.kind === "rexSplitPane";
    if (firstPane && panes.length) throw fail("窗格标识无效");
    const block = panes.find((b) => b.host_id === state.host_id)?.block_id;
    const located = block ? await locate({ session: a.session, block }) : undefined;
    const cwd = located?.cwd || Object.values(projects)[0] || homedir();
    return rexLayoutAction(a, cwd, block, firstPane);
  }
  const located = await locate(
    a,
    [
      "key",
      "uploadImage",
      "uploadFile",
      "send",
      "interrupt",
      "answer",
      "associate",
      "ptySend",
      "ptyInterrupt",
      "ptyAnswer",
      "dockGitAction",
    ].includes(a.kind),
    !!a.event ||
      ["detail", "older", "candidates", "autoAssociate"].includes(a.kind),
  );
  const { session, block, stamp, instance } = located;
  const b = capability(session, block, instance),
    r = byBlock.get(block.id);
  const paneCwd =
    located.cwd || manualTargets.get(block.id)?.m?.cwd || r?.cwd || "";
  if (a.event) {
    const original = store.get("push:" + id + ":" + a.event);
    if (
      !original ||
      original.session !== a.session ||
      original.block !== a.block
    )
      throw fail("提醒目标已变更");
    if (a.kind === "answer") {
      if (
        !original.request ||
        original.request !== a.request ||
        original.run !== a.run ||
        original.thread !== a.thread
      )
        throw fail("此提醒只可处理原请求");
    } else if (a.kind === "screen" || a.kind === "key") {
      if (
        !original.activity ||
        original.stamp !== stamp ||
        !sameObservation(
          original,
          await currentObservation(a, { stamp, block }),
        )
      )
        throw fail("原终端提醒已结束");
    } else if (a.kind === "paneSync" || a.kind === "terminalViewport") {
      const validRequest =
        !!original.request &&
        original.run === a.run &&
        original.thread === a.thread;
      const validTerminal =
        !!original.activity &&
        original.stamp === stamp &&
        sameObservation(
          original,
          await currentObservation(a, { stamp, block }),
        );
      if (!validRequest && !validTerminal) throw fail("原终端提醒已结束");
    } else throw fail("此操作不属于原提醒");
  }
  if (a.kind === "terminalViewport") {
    if (!a.size || a.stamp !== stamp || leases.get(id) !== a.lease || !store.device(id))
      throw fail("终端视图已失效");
    viewports.update(id, a, a.seq, a.size);
    return {};
  }
  if (DOCK_KINDS.has(a.kind)) {
    if (a.kind === "dockGitAction") {
      if (
        !a.stamp ||
        a.stamp !== stamp ||
        leases.get(id) !== a.lease ||
        !store.device(id)
      )
        throw fail("输入目标已失效");
      const { lease, ...business } = a;
      return store.once(id, a.op, business, () =>
        handleDockRpc(a.kind, a, paneCwd),
      );
    }
    const dockRes = await handleDockRpc(a.kind, a, paneCwd);
    if (a.kind === "dockFileRead" && dockRes?._imagePath) {
      const { _imagePath, _imageName, ...clean } = dockRes;
      const image = media.registerPath(id, _imagePath, { name: _imageName });
      return image ? { ...clean, image } : clean;
    }
    return dockRes;
  }
  if (REX_LAYOUT_KINDS.has(a.kind)) return rexLayoutAction(a, paneCwd);
  if (a.kind === "autoAssociate") {
    if (!b.manual) return { matched: false, candidatesCount: 0 };
    if (b.thread) return { matched: true, thread: b.thread };
    const m = manualTargets.get(block.id)?.m;
    if (!m || b.run !== a.run || b.stamp !== a.stamp)
      throw fail("关联目标已变更，请重新选择窗格");
    const screenText = await rex.capture(a, 120).catch(() => "");
    const match = await manual.autoAssociateByScreen(m, screenText);
    if (!match.matched) return match;
    const v = await locate(a, false, true);
    const fresh = capability(v.session, v.block, v.instance);
    if (
      !fresh.manual ||
      fresh.run !== a.run ||
      fresh.stamp !== a.stamp ||
      fresh.thread ||
      leases.get(id) !== a.lease ||
      !store.device(id)
    )
      throw fail("关联目标已变更，请重新选择窗格");
    store.set("association:" + b.run, {
      id: match.id,
      peers: match.peers,
      token: match.token,
      auto: true,
    });
    inventoryCache = null;
    paneHub.notify(a.block);
    return {
      matched: true,
      thread: match.id,
      confidence: match.confidence ?? "screen",
    };
  }
  if (a.kind === "paneSync") {
    if (a.viewport && a.stamp === stamp && leases.get(id) === a.lease && store.device(id)) {
      viewports.update(id, a, a.viewport.seq, a.viewport);
    }
    const readDetail = async (freshLoc, freshCap) => {
      if (freshCap.manual) {
        if (!freshCap.thread) return null;
        const m = manualTargets.get(freshLoc.block.id)?.m;
        if (!m) return null;
        try {
          const page = await manual.page(m, freshCap.thread, null, 80);
          return {
            ...page,
            mode: "history",
            stamp: freshLoc.stamp,
            run: freshCap.run,
            thread: freshCap.thread,
            source: freshCap.source,
            requests: [],
          };
        } catch {
          return null;
        }
      }
      const runObj = byBlock.get(freshLoc.block.id);
      if (runObj?.summary().writable && freshCap.mode === "live")
        return { ...runObj.snapshot(), mode: "live", stamp: freshLoc.stamp };
      if (freshCap.mode === "history") {
        const h = store.history(freshLoc.block.id);
        return {
          mode: freshCap.mode,
          stamp: freshLoc.stamp,
          run: freshCap.run,
          thread: freshCap.thread,
          turns: h ? JSON.parse(h.history) : [],
          requests: [],
        };
      }
      return null;
    };
    let latestLoc = located,
      latestCap = b,
      latestChatTurns = [],
      pendingChat = null;
    let firstPass = true;
    return paneHub.sync({
      deviceId: id,
      args: a,
      getStatus: async () => {
        if (!firstPass) {
          if (leases.get(id) !== a.lease || !store.device(id))
            throw fail("连接代数已过期，请重新同步");
          latestLoc = await locate(a, false, true);
          latestCap = capability(
            latestLoc.session,
            latestLoc.block,
            latestLoc.instance,
          );
        }
        firstPass = false;
        return {
          stamp: latestLoc.stamp,
          run: latestCap.run,
          thread: latestCap.thread,
          mode: latestCap.mode,
          actions: latestCap.actions,
          ptyWritable: !!latestCap.ptyWritable,
        };
      },
      getChat: () => {
        const cap = latestCap;
        const loc = latestLoc;
        pendingChat = (async () => {
          const cwd =
            loc.cwd ||
            manualTargets.get(loc.block.id)?.m?.cwd ||
            byBlock.get(loc.block.id)?.cwd ||
            "";
          const chat = hydrateDetailMedia(id, await readDetail(loc, cap), cwd);
          latestChatTurns = chat?.turns ?? [];
          const summary = cap.manual && chatPulse(chat);
          if (summary)
            observedChats.set(pulseKey(a.session, cap), {
              ...summary,
              updatedAt: chat.sourceUpdated,
              sourceAt: chat.sourceUpdated,
            });
          return chat;
        })();
        return pendingChat;
      },
      getScreen: async () => {
        metrics.screens++;
        const [rawFrame, chat] = await Promise.all([
          rex.screen(a),
          pendingChat?.catch(() => null),
        ]);
        const cwd =
          latestLoc.cwd ||
          manualTargets.get(latestLoc.block.id)?.m?.cwd ||
          byBlock.get(latestLoc.block.id)?.cwd ||
          "";
        const frame = attachScreenImages(
          id,
          rawFrame,
          chat?.turns ?? latestChatTurns,
          cwd,
        );
        return {
          ...frame,
          frameID: hexHash(JSON.stringify(rawFrame)),
          stamp: latestLoc.stamp,
          run: latestCap.run,
          thread: latestCap.thread,
        };
      },
    });
  }
  if (
    b.manual &&
    ["detail", "older", "candidates", "associate"].includes(a.kind)
  ) {
    const m = manualTargets.get(block.id)?.m;
    const assertTarget = (fresh) => {
      if (
        !fresh.manual ||
        fresh.run !== a.run ||
        fresh.stamp !== a.stamp ||
        fresh.thread !== a.thread ||
        leases.get(id) !== a.lease ||
        !store.device(id)
      )
        throw fail("关联目标已变更，请重新选择窗格");
    };
    assertTarget(b);
    const recheck = async () => {
      const v = await locate(a, false, true);
      assertTarget(capability(v.session, v.block, v.instance));
    };
    if (a.kind === "candidates") {
      let reason;
      const choices = await manual.choices(m, a.exact).catch(() => {
        reason = "本机历史来源暂不可读，可在原终端继续。";
        return [];
      });
      await recheck();
      return { choices, reason };
    }
    if (a.kind === "associate") {
      const { lease, ...business } = a;
      return store.once(id, a.op, business, async () => {
        const selected = await manual.associate(m, b, a.conversation);
        await recheck();
        store.set("association:" + b.run, selected);
        inventoryCache = null;
        return { thread: selected.id };
      });
    }
    const older = a.kind === "older";
    const page = await manual
      .page(m, b.thread, older ? a.cursor ?? null : null, older ? 15 : 80)
      .catch(() => {
        throw fail("原对话的结构化记录暂不可读取，可切换原终端");
      });
    await recheck();
    return hydrateDetailMedia(
      id,
      {
        ...page,
        mode: "history",
        stamp,
        run: b.run,
        thread: b.thread,
        source: b.source,
        requests: [],
      },
      paneCwd,
    );
  }
  if (["candidates", "associate"].includes(a.kind))
    throw fail("窗格来源已变更");
  if (a.kind === "screen") {
    metrics.screens++;
    const rawFrame = await rex.screen(a);
    let turns = [];
    if (r?.summary().writable && b.mode === "live") {
      turns = hydrateDetailMedia(id, r.snapshot(), paneCwd)?.turns ?? [];
    } else if (b.manual && b.thread) {
      const m = manualTargets.get(block.id)?.m;
      if (m) {
        const page = await manual.page(m, b.thread, null, 20).catch(() => null);
        turns = hydrateDetailMedia(id, page ? { ...page, thread: b.thread } : null, paneCwd)?.turns ?? [];
      }
    }
    const frame = attachScreenImages(id, rawFrame, turns, paneCwd);
    return {
      ...frame,
      ...(b.manual && { frameID: hexHash(JSON.stringify(rawFrame)) }),
      stamp,
      run: b.run,
      thread: b.thread,
    };
  }
  if (a.kind === "detail") {
    if (
      (a.run || a.thread) &&
      (a.run !== b.run || a.thread !== b.thread || a.stamp !== stamp)
    )
      throw fail("原运行已变更");
    if (r?.summary().writable && b.mode === "live")
      return hydrateDetailMedia(id, { ...r.snapshot(), mode: "live", stamp }, paneCwd);
    const h = store.history(block.id);
    return hydrateDetailMedia(
      id,
      {
        mode: b.mode,
        stamp,
        run: b.run,
        thread: b.thread,
        turns: h && b.mode === "history" ? JSON.parse(h.history) : [],
        requests: [],
      },
      paneCwd,
    );
  }
  if (a.kind === "older") {
    if (!r || b.mode !== "live") return { turns: [] };
    return hydrateDetailMedia(id, { ...(await r.older(a)), thread: b.thread }, paneCwd);
  }
  if (
    !a.stamp ||
    a.stamp !== stamp ||
    leases.get(id) !== a.lease ||
    !store.device(id)
  )
    throw fail("输入目标已失效");
  if (a.kind === "uploadImage" || a.kind === "uploadFile") {
    if (a.run !== b.run || a.thread !== b.thread) throw fail("运行已变更");
    return saveAttachment({
      stateDir: dir,
      store,
      deviceId: id,
      name: a.name,
      mime: a.mime,
      data: a.data,
      file: a.kind === "uploadFile",
    });
  }
  if (a.kind === "key") {
    if (a.run !== b.run || a.thread !== b.thread) throw fail("运行已变更");
    if (b.manual) {
      const frame = await rex.screen(a);
      if (!a.frameID || hexHash(JSON.stringify(frame)) !== a.frameID)
        throw fail("原终端画面已变化，请核对后重试");
      const v = await locate(a, true);
      const checked = capability(v.session, v.block, v.instance);
      if (
        checked.run !== a.run ||
        checked.thread !== a.thread ||
        leases.get(id) !== a.lease ||
        !store.device(id)
      )
        throw fail("输入目标已失效");
    }
    const counter = store.get("key:" + id, { lease: "", seq: 0 });
    if (counter.lease === a.lease && a.seq <= counter.seq)
      throw fail("按键已处理");
    if (!Number.isSafeInteger(a.seq) || a.seq <= 0) throw fail("无效按键序号");
    store.set("key:" + id, { lease: a.lease, seq: a.seq });
    metrics.keys++;
    if (a.lineInput === true || a.attachments != null) {
      const text = a.attachments == null
        ? a.text : terminalAttachmentLine(store, id, a.attachments, a.text);
      if (typeof text !== "string" || !text.length || text.length > 8192 || /[^\P{Cc}\t\r\n]/u.test(text))
        throw fail("无效终端输入");
      await rex.pasteForSubmit(a, text);
    } else await rex.input(a, a);
    paneHub.notify(a.block);
    return { sent: true };
  }
  if (["ptySend", "ptyInterrupt", "ptyAnswer"].includes(a.kind)) {
    if (a.run !== b.run || a.thread !== b.thread) throw fail("运行已变更");
    const { lease, ...business } = a;
    return store.once(id, a.op, business, async () => {
      if (!b.manual || !b.ptyWritable) throw fail("当前窗格不支持终端写入");
      let result;
      if (a.kind === "ptySend") {
        result = await ptySend({
          rex,
          target: a,
          text: a.text ?? "",
          imagePaths: resolveAttachments(store, id, a.images),
          mode: a.mode ?? "send",
        });
      } else if (a.kind === "ptyInterrupt") {
        result = await ptyInterrupt({ rex, target: a, agent: b.agent });
      } else {
        result = await ptyAnswer({
          rex,
          target: a,
          expectedFrameID: a.frameID,
          key: a.key,
          text: a.text,
        });
      }
      paneHub.notify(a.block);
      return result;
    });
  }
  if (!["send", "interrupt", "answer"].includes(a.kind)) throw fail("未知操作");
  const { lease, ...business } = a;
  return store.once(id, a.op, business, async () => {
    if (b.mode !== "live" || !r) throw fail("只读历史");
    try {
      r.check(a);
    } catch (e) {
      throw fail(e.message);
    }
    const args = a.kind === "send"
      ? { ...a, imagePaths: resolveAttachments(store, id, a.images) }
      : a;
    const res = await r.action(a.kind, args);
    paneHub.notify(a.block);
    return res;
  });
}
function pairRequest(req, a) {
  const id = peer(req);
  if (!id) throw fail("缺少设备身份证书");
  if (req.url === "/pair/start") {
    if (a.token && (!validPair(invite) || a.token !== invite.token))
      throw fail("邀请已失效");
    if (!a.token && req.socket?._viaRelay === true)
      throw fail("远程配对需要邀请码");
    if (
      !safeString(a.name, 80) ||
      typeof a.commit !== "string" ||
      !/^([a-f0-9]{64})$/.test(a.commit)
    )
      throw fail("邀请已失效");
    for (const [k, p] of pairings) if (!validPair(p)) pairings.delete(k);
    if (pairings.size >= 8) throw fail("配对请求过多");
    const p = {
      id,
      mac,
      name: a.name,
      handle: randomUUID(),
      nonce: randomBytes(32).toString("hex"),
      commit: a.commit,
      expires: a.token ? invite.expires : Date.now() + 120000,
      token: a.token || "",
      direct: !a.token,
      status: "challenge",
    };
    pairings.set(p.handle, p);
    return { handle: p.handle, nonce: p.nonce, mac, pin: identity.pin };
  }
  const p = pairings.get(a.handle);
  if (!validPair(p) || p.id !== id) throw fail("配对已过期");
  if (req.url === "/pair/reveal") {
    if (p.status !== "challenge" || hexHash(a.secret) !== p.commit)
      throw fail("校验失败");
    p.code = hexHash([p.handle, p.nonce, a.secret, identity.pin, id].join("|"))
      .slice(0, 9)
      .toUpperCase()
      .match(/.../g)
      .join(" ");
    p.status = "pending";
    return { status: p.status, code: p.code };
  }
  if (req.url === "/pair/status")
    return {
      status: p.status,
      remote: settings.enabled ? settings.remote?.url ?? "" : "",
    };
  throw fail("未知请求");
}
const hostTLS = {
  ...identity,
  requestCert: true,
  rejectUnauthorized: false,
  minVersion: "TLSv1.3",
};
const server = https.createServer(
  hostTLS,
  async (req, res) => {
    try {
      if (req.method !== "POST") throw fail("仅接受 POST");
      const a = await input(req);
      if (req.url === "/rpc") return send(res, 200, await api(own(req), a));
      if (req.url === "/identity")
        return send(res, 200, {
          mac,
          name: cfg.name ?? hostname(),
          pin: identity.pin,
        });
      return send(res, 200, pairRequest(req, a));
    } catch (e) {
      send(res, 400, { error: e.message });
    }
  },
);
server.on("secureConnection", (s) => {
  clients.add(s);
  s.once("close", () => clients.delete(s));
});
server.on("tlsClientError", (err) => {
  if (err && err.code !== "ECONNRESET")
    console.error("[tls]", err.code || err.message);
});
server.listen(cfg.port ?? 0, cfg.bind ?? "127.0.0.1", () => {
  console.log(JSON.stringify({ host: endpoint(), mac }));
  if (cfg.bonjour) {
    discovery = spawn(
      "/usr/bin/dns-sd",
      [
        "-R",
        cfg.name ?? hostname(),
        "_paneferry._tcp",
        "local.",
        String(server.address().port),
        "id=" + mac,
      ],
      { stdio: "ignore" },
    );
    discovery.on("error", () => {});
  }
});
let relayIngress;
function relayTick() {
  const c = settings.remote;
  if (!settings.enabled || !c) return;
  // The HTTPS request sees the inner phone TLS socket, not the relay transport.
  relayIngress ??= tls.createServer(hostTLS, (s) => {
    s._viaRelay = true;
    server.emit("secureConnection", s);
  });
  while (pipes.size < 8) {
    const s = tls.connect({
      host: c.host,
      port: c.port,
      ca: readFileSync(c.ca),
      servername: c.servername ?? "localhost",
      minVersion: "TLSv1.3",
    });
    pipes.add(s);
    s.once("secureConnect", () => {
      s.write(c.token + "\n");
      relayIngress.emit("connection", s);
    });
    s.on("error", () => {});
    s.once("close", () => pipes.delete(s));
  }
}
const tick = setInterval(() => {
  try {
    relayTick();
  } catch {}
}, 800);
const watchTick = setInterval(() => {
  drainNotifications().catch(() => {});
  if (store.db.prepare("select 1 from watches limit 1").get())
    inventory().catch(() => {});
}, 3000);
const adminPath = join(dir, "admin.sock");
const admin = http.createServer(async (req, res) => {
  try {
    const a = await input(req);
    if (a.action === "invite")
      invite = invitation(
        mac,
        endpoint(),
        identity.pin,
        settings.enabled ? settings.remote?.url : "",
      );
    else if (a.action === "allow" || a.action === "deny") {
      const p = pairings.get(a.value);
      if (!validPair(p) || p.status !== "pending") throw fail("请求已失效");
      const direct = p.direct && p.token === "";
      if (!direct && (!validPair(invite) || invite.token !== p.token))
        throw fail("请求已失效");
      if (a.action === "allow") {
        store.db
          .prepare("insert or replace into devices values(?,?,0)")
          .run(p.id, p.name);
        p.status = "approved";
        if (p.token) invite = null;
        for (const other of pairings.values()) {
          if (other.status !== "challenge" && other.status !== "pending")
            continue;
          if (
            (p.token && other.token === p.token) ||
            (other.status === "pending" && other.id === p.id)
          )
            other.status = "denied";
        }
      } else p.status = "denied";
    } else if (a.action === "revoke") {
      store.db.prepare("update devices set revoked=1 where id=?").run(a.value);
      viewports.clear(a.value);
      leases.delete(a.value);
      store.set("apns:" + a.value, null);
      store.db.prepare("delete from watches where device=?").run(a.value);
      store.db.prepare("delete from outbox where device=?").run(a.value);
      for (const s of clients) {
        const raw = s.getPeerCertificate()?.raw;
        if (raw && hexHash(raw) === a.value) s.destroy();
      }
    } else if (a.action === "remote") {
      if (a.value === "off") {
        settings.enabled = false;
        for (const s of pipes) s.destroy();
      } else {
        const c = a.value === "on" ? settings.remote : JSON.parse(a.value);
        if (
          !c ||
          !c.url?.startsWith("https://") ||
          !c.host ||
          !c.token ||
          !existsSync(c.ca)
        )
          throw fail("请配置完整中继参数");
        settings = { enabled: true, remote: c };
      }
      store.set("remote", settings);
    } else if (a.action === "shutdown") {
      send(res, 200, { ok: true, pid: process.pid });
      setTimeout(stop, 40);
      return;
    } else if (a.action !== "status") throw fail("未知管理操作");
    send(res, 200, {
      pid: process.pid,
      startedAt,
      name: cfg.name ?? hostname(),
      url: endpoint(),
      mac,
      rex: cfg.rex,
      projects: Object.values(projects),
      invite: validPair(invite) ? invite : null,
      remote: settings.enabled,
      remoteURL: settings.remote?.url ?? "",
      metrics,
      devices: store.db
        .prepare("select id,name from devices where revoked=0")
        .all(),
      pending: [...pairings.values()]
        .filter((p) => p.status === "pending" && validPair(p))
        .map(({ handle, name, code }) => ({ handle, name, code })),
    });
  } catch (e) {
    send(res, 400, { error: e.message });
  }
});
admin.on("error", (e) => {
  console.error(e.message);
  process.exit(1);
});
admin.listen(adminPath, () => chmodSync(adminPath, 0o600));
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(tick);
  clearInterval(watchTick);
  for (const id of viewports.devices.keys()) viewports.clear(id);
  paneHub.stop();
  discovery?.kill();
  for (const r of runs.values()) r.close();
  for (const s of pipes) s.destroy();
  for (const s of clients) s.destroy();
  server.close();
  admin.close();
  try {
    if (existsSync(adminPath)) unlinkSync(adminPath);
  } catch {}
  setTimeout(() => process.exit(0), 150);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
