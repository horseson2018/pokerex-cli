import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  resolveAttachments,
  saveAttachment,
  terminalAttachmentLine,
} from "../host/attachments.mjs";
import { projectItem, Run } from "../host/codex.mjs";
import { ptySend } from "../host/pty-chat.mjs";
import { credentials, hexHash } from "../host/security.mjs";

const jpeg = Buffer.from("ffd8ffe00010", "hex");
const png = Buffer.from("89504e470d0a1a0a", "hex");
const limit = 4 * 1024 * 1024;

test("attachments validate bytes and ownership, use private paths, and prune expired files", (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "pf-images-"));
  t.after(() => rmSync(stateDir, { force: true, recursive: true }));
  const store = new Map();
  const save = (mime, bytes) =>
    saveAttachment({
      stateDir,
      store,
      deviceId: "phone",
      name: "../folder\\safe\u0000.jpg",
      mime,
      data: typeof bytes === "string" ? bytes : bytes.toString("base64"),
    });
  const root = join(stateDir, "attachments");
  const oldDir = join(root, "old");
  mkdirSync(oldDir, { recursive: true, mode: 0o700 });
  const old = new Date(Date.now() - 8 * 86400000);
  for (const path of [join(oldDir, "old.gif"), join(root, "old.png")]) {
    writeFileSync(path, png);
    utimesSync(path, old, old);
  }
  utimesSync(oldDir, old, old);
  const images = [
    ["image/jpeg", jpeg, "jpg"],
    ["image/png", png, "png"],
    ["image/gif", Buffer.from("GIF87a"), "gif"],
    ["image/gif", Buffer.from("GIF89a"), "gif"],
    ["image/webp", Buffer.from("RIFF0000WEBP"), "webp"],
  ];
  const saved = images.map(([mime, bytes, ext]) => {
    const image = save(mime, bytes);
    assert.equal(image.name, "safe.jpg");
    assert.equal(image.mime, mime);
    assert.equal(image.size, bytes.length);
    assert.match(image.id, /^[a-f0-9-]{36}$/);
    assert.equal(basename(image.path), image.id + "." + ext);
    assert.match(basename(dirname(image.path)), /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(dirname(dirname(image.path)), root);
    assert.equal(statSync(root).mode & 0o777, 0o700);
    assert.equal(statSync(dirname(image.path)).mode & 0o777, 0o700);
    assert.equal(statSync(image.path).mode & 0o777, 0o600);
    assert.deepEqual(readFileSync(image.path), bytes);
    const { createdAt, deviceId, ...metadata } = store.get(
      "attachment:" + image.id,
    );
    assert.equal(deviceId, "phone");
    assert.ok(Number.isSafeInteger(createdAt));
    assert.deepEqual(metadata, image);
    return image;
  });
  assert.ok(!existsSync(oldDir) && !existsSync(join(root, "old.png")));
  const ids = saved.slice(0, 4).map((image) => image.id);
  const resolve = (ids, device = "phone") =>
    resolveAttachments(store, device, ids);
  assert.deepEqual(
    resolve(ids),
    saved.slice(0, 4).map((image) => image.path),
  );
  assert.deepEqual(resolve(null), []);
  for (const invalid of [
    [],
    "id",
    [null],
    [...ids, "extra"],
    [ids[0], "missing"],
  ])
    assert.throws(() => resolve(invalid), { definite: true });
  assert.throws(() => resolve(ids, "other"), { definite: true });
  unlinkSync(saved[0].path);
  assert.throws(() => resolve(ids), { definite: true });
  for (const [mime, bytes] of [
    ["image/png", jpeg],
    ["image/webp", Buffer.from("RIFF0000nope")],
    ["image/gif", Buffer.from("GIF80a")],
    ["image/svg+xml", png],
    ["image/jpeg", ""],
    ["image/jpeg", jpeg.toString("base64") + "!"],
    ["image/jpeg", " /9j/"],
    ["image/png", Buffer.alloc(limit + 1)],
  ])
    assert.throws(() => save(mime, bytes), { definite: true });
  const max = Buffer.alloc(limit);
  jpeg.copy(max);
  assert.equal(save("image/jpeg", max).size, limit);
});

test("terminal files preserve names and bytes and arrive as distinct shell arguments", (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "pf-terminal-"));
  t.after(() => rmSync(stateDir, { force: true, recursive: true }));
  const store = new Map();
  const file = (name, data) => saveAttachment({
    stateDir, store, deviceId: "phone", file: true,
    mime: "application/octet-stream", name, data,
  });
  const doc = file("../设计稿 v1's.txt", Buffer.from("手机附件").toString("base64"));
  const empty = file("empty.txt", "");
  assert.equal(basename(doc.path), "设计稿 v1's.txt");
  assert.equal(readFileSync(doc.path, "utf8"), "手机附件");
  const ids = [doc.id, empty.id];
  const line = terminalAttachmentLine(store, "phone", ids, "printf '%s\\n'");
  assert.equal(execFileSync("/bin/sh", ["-c", line], {encoding: "utf8"}), doc.path + "\n" + empty.path + "\n");
  assert.throws(() => resolveAttachments(store, "phone", ids));
  assert.throws(() => terminalAttachmentLine(store, "other", ids, ""));
  unlinkSync(doc.path);
  assert.throws(() => terminalAttachmentLine(store, "phone", ids, ""));
});

test("Codex starts and steers with local images in order, and projects user image labels", async () => {
  const run = new Run("/tmp", "/tmp", () => {});
  run.thread = "thread";
  const target = { run: run.id, thread: run.thread, op: randomUUID() };
  const calls = [];
  run.rpc = async (method, params) => {
    calls.push([method, params]);
    return { turn: { id: "turn" } };
  };
  const imagePaths = ["/tmp/one.jpg", "/tmp/two.png"];
  const images = imagePaths.map((path) => ({ type: "localImage", path }));
  await run.action("send", { ...target, text: "", imagePaths });
  assert.deepEqual(calls[0], [
    "turn/start",
    {
      threadId: run.thread,
      input: images,
      clientUserMessageId: target.op,
    },
  ]);
  run.active = "turn";
  const text = " 看第二张 ";
  const content = [...images, { type: "text", text, text_elements: [] }];
  await run.action("send", { ...target, turn: run.active, text, imagePaths });
  assert.deepEqual(calls[1], [
    "turn/steer",
    {
      threadId: run.thread,
      expectedTurnId: run.active,
      input: content,
      clientUserMessageId: target.op,
    },
  ]);
  for (const args of [{ text: " " }, { text: "x".repeat(64001), imagePaths }])
    await assert.rejects(run.action("send", { ...target, ...args }), {
      definite: true,
    });
  const project = (content) =>
    projectItem({ type: "userMessage", content }).text;
  assert.equal(project(images), "[图片] one.jpg\n[图片] two.png");
  assert.equal(project(content), "[图片] one.jpg\n[图片] two.png\n" + text);
  assert.equal(
    project([{ type: "image", url: "https://host/p/photo.jpg?q=1" }]),
    "[图片] photo.jpg",
  );
  assert.equal(
    project([{ type: "image", url: "data:image/jpeg;base64,AAAA" }]),
    "[图片]",
  );
});

test("PTY sends the complete image message once and rejects unsafe paths or excess length", async () => {
  const target = { session: "s", block: "b" };
  const writes = [];
  const rex = {
    sendBracketed: async (dest, text) => writes.push([dest, text]),
  };
  const imagePaths = ["/tmp/a b.jpg", "/tmp/b.png"];
  const send = (args) => ptySend({ rex, target, imagePaths, ...args });
  await send({});
  await send({ text: " 看图 ", mode: "steer" });
  assert.deepEqual(writes, [
    [target, "/tmp/a b.jpg\n/tmp/b.png\n请查看以上图片"],
    [target, "/tmp/a b.jpg\n/tmp/b.png\n\n 看图 "],
  ]);
  for (const path of [
    "relative.jpg",
    "/tmp/../bad",
    "/tmp/a\nb",
    "/tmp/a\rb",
    "/tmp/x\x1b",
    "/tmp/x\x00",
  ])
    await assert.rejects(send({ imagePaths: [path] }), { definite: true });
  await assert.rejects(send({ text: "x".repeat(32000) }), { definite: true });
  assert.equal(writes.length, 2);
});

function post(transport, options, path, body) {
  return new Promise((resolve, reject) => {
    const req = transport.request(
      { ...options, path, method: "POST", agent: false },
      async (res) => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          const data = JSON.parse(Buffer.concat(chunks));
          if (data.error) throw Error(data.error);
          resolve(data);
        } catch (err) {
          reject(err);
        }
      },
    );
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(Error("Host request timed out")));
    req.end(JSON.stringify(body));
  });
}

async function hostFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pf-v04-"));
  const children = [];
  t.after(async () => {
    for (const { child } of children) child.kill();
    await Promise.all(children.map(({ closed }) => closed));
    rmSync(dir, { recursive: true, force: true });
  });
  async function start(name, config) {
    const file = join(dir, name + ".json");
    writeFileSync(file, JSON.stringify(config));
    const script = fileURLToPath(
      new URL("../host/" + name + ".mjs", import.meta.url),
    );
    const child = spawn(process.execPath, [script, file], {
      env: { ...process.env, PATH: dir + delimiter + process.env.PATH },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    children.push({ child, closed });
    let stderr = "";
    child.stderr.on("data", (b) => {
      stderr += b;
    });
    const lines = createInterface({ input: child.stdout });
    return Promise.race([
      once(lines, "line").then(([line]) => line),
      closed.then(() => {
        throw Error(name + " exited: " + stderr);
      }),
    ]);
  }
  function identity(name) {
    const folder = join(dir, name);
    mkdirSync(folder);
    return credentials(folder, true);
  }
  mkdirSync(join(dir, "relay"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "2",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
      "-keyout",
      join(dir, "relay/host.key"),
      "-out",
      join(dir, "relay/host.crt"),
    ],
    { stdio: "ignore" },
  );
  const phone = identity("phone");
  const other = identity("other");
  const host = identity("state");
  const reserve = net.createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const hostPort = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const token = randomUUID();
  const relay = await start("relay", {
    hostPort,
    phonePort: 0,
    token,
    key: join(dir, "relay/host.key"),
    cert: join(dir, "relay/host.crt"),
  });
  const relayPort = Number(relay.match(/listening (\d+)$/)[1]);
  // Only Rex pane discovery is simulated. HTTP, both TLS layers and SQLite use the production host.
  writeFileSync(
    join(dir, "rex"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("server.status")) console.log(JSON.stringify({ instance_id: "rex", host_id: "mac" }));
else if (args.includes("inspect")) console.log(JSON.stringify({ session_id: "s", block: {
  block_id: "b", host_id: "mac", creator_name: "com.superlogical.terminal"
} }));
else if (args.includes("process")) console.log(JSON.stringify({ foreground: { pid: 123, name: "sh" } }));
else if (args.includes("send")) {
  const fs = require("node:fs");
  fs.writeFileSync(require("node:path").join(__dirname, "terminal-input"), fs.readFileSync(0));
}
else process.exit(1);
`,
    { mode: 0o700 },
  );
  const { host: url } = JSON.parse(
    await start("main", {
      lab: true,
      bind: "127.0.0.1",
      port: 0,
      state: join(dir, "state"),
      rex: "unix:///fixture",
      remote: {
        host: "127.0.0.1",
        port: hostPort,
        ca: join(dir, "relay/host.crt"),
        servername: "localhost",
        token,
        url: "https://127.0.0.1:" + relayPort,
      },
    }),
  );
  const admin = (action, value) =>
    post(http, { socketPath: join(dir, "state/admin.sock") }, "/", {
      action,
      value,
    });
  const request = (path, body, { remote = false, device = phone } = {}) =>
    post(
      https,
      {
        host: "127.0.0.1",
        port: remote ? relayPort : new URL(url).port,
        key: device.key,
        cert: device.cert,
        ca: host.cert,
        checkServerIdentity: (_, cert) =>
          hexHash(cert.raw) === host.pin ? undefined : Error("wrong host"),
      },
      path,
      body,
    );
  // The host registers outbound relay sockets on an 800 ms timer.
  const deadline = Date.now() + 6000;
  for (;;) {
    try {
      await request("/identity", {}, { remote: true });
      break;
    } catch (err) {
      if (err.code !== "ECONNRESET" || Date.now() >= deadline) throw err;
      await delay(50);
    }
  }
  return { request, admin, phone, other, host, dir };
}

test(
  "direct pairing requires Mac SAS approval, relay pairing requires an invite, and uploads replay",
  { timeout: 30000 },
  async (t) => {
    const { request, admin, phone, other, host, dir } = await hostFixture(t);
    const secret = randomUUID();
    const args = { name: "iPhone", commit: hexHash(secret) };
    const start = (token, opts) =>
      request("/pair/start", { ...args, token }, opts);
    async function pending(challenge, device = phone) {
      const { handle, nonce } = challenge;
      const code = hexHash(
        [handle, nonce, secret, host.pin, device.pin].join("|"),
      )
        .slice(0, 9)
        .toUpperCase()
        .match(/.../g)
        .join(" ");
      assert.deepEqual(
        await request("/pair/reveal", { handle, secret }, { device }),
        { status: "pending", code },
      );
      assert.equal(
        (await admin("status")).pending.find((p) => p.handle === handle)?.code,
        code,
      );
      return handle;
    }
    assert.equal((await admin("status")).invite, null);
    await assert.rejects(start("bad"), /邀请已失效/);
    await assert.rejects(start("", { remote: true }), /远程配对需要邀请码/);
    const challenge = await start("");
    await assert.rejects(admin("allow", challenge.handle), /请求已失效/);
    const first = await pending(challenge);
    await assert.rejects(request("/rpc", { kind: "connect" }), /设备未配对/);
    const duplicate = await pending(await start(""));
    const unrelated = await pending(await start("", { device: other }), other);
    const { invite } = await admin("invite");
    await assert.rejects(start("bad", { remote: true }), /邀请已失效/);
    await assert.rejects(start("", { remote: true }), /远程配对需要邀请码/);
    const allowed = await admin("allow", first);
    assert.equal(allowed.invite.token, invite.token);
    assert.deepEqual(allowed.devices, [{ id: phone.pin, name: args.name }]);
    assert.equal(
      (await request("/pair/status", { handle: first })).status,
      "approved",
    );
    assert.equal(
      (await request("/pair/status", { handle: duplicate })).status,
      "denied",
    );
    assert.deepEqual(
      allowed.pending.map((p) => p.handle),
      [unrelated],
    );
    await admin("deny", unrelated);
    const qr = await pending(
      await start(invite.token, { remote: true, device: other }),
      other,
    );
    assert.equal((await admin("allow", qr)).invite, null);
    await assert.rejects(start(invite.token), /邀请已失效/);

    const { lease } = await request("/rpc", { kind: "connect" });
    const rpc = (args) => request("/rpc", { lease, ...args });
    const pane = { session: "s", block: "b" };
    const { stamp, run, thread } = await rpc({ ...pane, kind: "detail" });
    const image = Buffer.alloc(limit);
    png.copy(image);
    const upload = {
      ...pane,
      stamp,
      run,
      thread,
      op: randomUUID(),
      kind: "uploadImage",
      name: "full.png",
      mime: "image/png",
      data: image.toString("base64"),
    };
    const receipt = await rpc(upload);
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.result.size, limit);
    assert.deepEqual(readFileSync(receipt.result.path), image);
    assert.deepEqual(await rpc(upload), receipt);
    assert.deepEqual(await rpc({ kind: "receipt", op: upload.op }), receipt);
    await assert.rejects(
      rpc({ ...upload, data: png.toString("base64") }),
      /操作编号冲突/,
    );
    for (const field of ["stamp", "run", "thread"]) {
      const stale = await rpc({
        ...upload,
        [field]: "stale",
        op: randomUUID(),
        data: png.toString("base64"),
      });
      assert.equal(stale.status, "rejected");
    }
    assert.deepEqual(readdirSync(dirname(receipt.result.path)), [
      basename(receipt.result.path),
    ]);
    const file = {...upload, kind: "uploadFile", op: randomUUID(), name: "notes.txt",
      mime: "application/octet-stream", data: Buffer.from("mobile attachment").toString("base64")};
    const document = await rpc(file);
    assert.equal(document.status, "completed");
    assert.equal(readFileSync(document.result.path, "utf8"), "mobile attachment");
    assert.deepEqual(await rpc(file), document);
    const line = {...pane, stamp, run, thread, kind: "key", seq: 1, lineInput: true,
      text: "read", attachments: [document.result.id, receipt.result.id]};
    assert.deepEqual(await rpc(line), {sent: true});
    assert.equal(readFileSync(join(dir, "terminal-input"), "utf8"),
      "read " + document.result.path + " " + receipt.result.path);
    await assert.rejects(rpc(line), /按键已处理/);
    await admin("revoke", phone.pin);
    await assert.rejects(rpc(upload), /设备未配对或已撤销/);
  },
);
