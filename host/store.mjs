import { DatabaseSync } from "node:sqlite";
import { chatPulse, nextPulse } from "./pulse.mjs";
import { createHash, randomUUID } from "node:crypto";
export function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, stable(value[k])]),
    );
  return value;
}
export class Store {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY,name TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS receipts(device TEXT,op TEXT,digest TEXT,status TEXT,result TEXT,PRIMARY KEY(device,op));
      CREATE TABLE IF NOT EXISTS bindings(block TEXT PRIMARY KEY,session TEXT,run TEXT,thread TEXT,history TEXT);
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE IF NOT EXISTS signals(id TEXT PRIMARY KEY,block TEXT,session TEXT,data TEXT,at INTEGER);
      CREATE TABLE IF NOT EXISTS outbox(event TEXT PRIMARY KEY,device TEXT,at INTEGER);
      CREATE TABLE IF NOT EXISTS watches(device TEXT,session TEXT,PRIMARY KEY(device,session));
      UPDATE receipts SET status='unknown' WHERE status='dispatching';`);
  }
  get(k, def) {
    const r = this.db.prepare("select value from settings where key=?").get(k);
    return r ? JSON.parse(r.value) : def;
  }
  set(k, v) {
    this.db
      .prepare("insert or replace into settings values(?,?)")
      .run(k, JSON.stringify(v));
  }
  device(id) {
    return this.db
      .prepare("select * from devices where id=? and revoked=0")
      .get(id);
  }
  receipt(id, op) {
    const r = this.db
      .prepare("select status,result from receipts where device=? and op=?")
      .get(id, op);
    return r
      ? { status: r.status, result: JSON.parse(r.result ?? "null") }
      : { status: "absent" };
  }
  replay(id, op, args) {
    if (typeof op !== "string") return null;
    const row = this.db
      .prepare("select digest from receipts where device=? and op=?")
      .get(id, op);
    if (!row) return null;
    const digest = createHash("sha256")
      .update(JSON.stringify(stable(args)))
      .digest("hex");
    if (row.digest !== digest) throw Error("操作编号冲突");
    return this.receipt(id, op);
  }
  async once(id, op, args, fn) {
    if (typeof op !== "string" || !/^[\da-f-]{36}$/i.test(op))
      throw Error("操作编号无效");
    const digest = createHash("sha256")
      .update(JSON.stringify(stable(args)))
      .digest("hex");
    const prev = this.db
      .prepare("select digest from receipts where device=? and op=?")
      .get(id, op);
    if (prev) {
      if (prev.digest !== digest) throw Error("操作编号冲突");
      return this.receipt(id, op);
    }
    this.db
      .prepare("insert into receipts values(?,?,?,'dispatching',NULL)")
      .run(id, op, digest);
    try {
      const result = await fn();
      this.db
        .prepare(
          "update receipts set status=?,result=? where device=? and op=?",
        )
        .run("completed", JSON.stringify(result ?? {}), id, op);
    } catch (e) {
      this.db
        .prepare(
          "update receipts set status=?,result=? where device=? and op=?",
        )
        .run(
          e.definite ? "rejected" : "unknown",
          JSON.stringify({ message: e.message }),
          id,
          op,
        );
    }
    return this.receipt(id, op);
  }
  saveRun(target, run) {
    if (!run.thread) return;
    const turns = run.snapshot().turns;
    const k = "pulse:" + target.block;
    const last = this.get(k);
    const sample = chatPulse({ turns });
    const value = nextPulse(
      last?.thread === run.thread && last?.run === run.id ? last : null,
      sample,
    );
    if (
      value &&
      (value.updatedAt !== last?.updatedAt ||
        last.thread !== run.thread ||
        last.run !== run.id ||
        last.item !== value.item ||
        last.preview !== value.preview)
    )
      this.set(k, { ...value, thread: run.thread, run: run.id });
    this.db
      .prepare("insert or replace into bindings values(?,?,?,?,?)")
      .run(
        target.block,
        target.session,
        run.id,
        run.thread,
        JSON.stringify(turns),
      );
  }
  binding(block) {
    return this.db
      .prepare("select session,run,thread from bindings where block=?")
      .get(block);
  }
  history(block) {
    return this.db.prepare("select * from bindings where block=?").get(block);
  }
  signal(key, session, block, data) {
    const r = this.db
      .prepare("insert or ignore into signals values(?,?,?,?,?)")
      .run(key, block, session, JSON.stringify(data), Date.now());
    return !!r.changes;
  }
  installID() {
    let id = this.get("macID");
    if (!id) {
      id = randomUUID();
      this.set("macID", id);
    }
    return id;
  }
}
