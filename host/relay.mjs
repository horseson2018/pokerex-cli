import net from "node:net";
import { NotificationProvider } from "./push.mjs";
import { join, dirname } from "node:path";
import tls from "node:tls";
import fs from "node:fs";
import { timingSafeEqual, createHash } from "node:crypto";
const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
process.umask(0o077);
const notifier = new NotificationProvider(
  cfg,
  join(dirname(process.argv[2]), "relay-receipts.sqlite"),
);
const expected = Buffer.from(cfg.token, "utf8");
const pool = [],
  calls = new Set();
let serial = 0;
const control = tls.createServer(
  {
    key: fs.readFileSync(cfg.key),
    cert: fs.readFileSync(cfg.cert),
    minVersion: "TLSv1.3",
  },
  (sock) => {
    let buffer = Buffer.alloc(0);
    sock.setTimeout(5000, () => sock.destroy());
    sock.on("error", () => {});
    function register(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 4096) return sock.destroy();
      if (!buffer.includes(10)) return;
      const line = buffer.subarray(0, buffer.indexOf(10)).toString();
      const parts = line.split(" ");
      const push = parts[0] === "PUSH";
      const token = Buffer.from(push ? (parts[1] ?? "") : line);
      if (
        token.length !== expected.length ||
        !timingSafeEqual(token, expected) ||
        pool.length >= 32
      )
        return sock.destroy();
      sock.removeListener("data", register);
      if (push) {
        try {
          const notice = JSON.parse(Buffer.from(parts[2], "base64url"));
          notifier.deliver(notice).then(
            () => sock.end("OK\n"),
            () => sock.end("ERR\n"),
          );
        } catch {
          sock.destroy();
        }
        return;
      }
      sock.setTimeout(0);
      sock.pause();
      pool.push(sock);
      sock.on("close", () => {
        const i = pool.indexOf(sock);
        if (i >= 0) pool.splice(i, 1);
      });
    }
    sock.on("data", register);
  },
);
const ingress = net.createServer((client) => {
  client.on("error", () => {});
  const mac = pool.shift();
  if (!mac || calls.size >= 64) {
    client.destroy();
    mac?.destroy();
    return;
  }
  const n = ++serial;
  calls.add(client);
  let sent = 0,
    received = 0;
  const hash = createHash("sha256");
  client.on("data", (b) => {
    sent += b.length;
    hash.update(b);
  });
  mac.on("data", (b) => {
    received += b.length;
  });
  client.pipe(mac);
  mac.pipe(client);
  client.setTimeout(120000, () => client.destroy());
  let done = false;
  function finish() {
    if (done) return;
    done = true;
    calls.delete(client);
    mac.destroy();
    client.destroy();
    console.log(
      JSON.stringify({
        tunnel: n,
        clientBytes: sent,
        hostBytes: received,
        wireHash: hash.digest("hex"),
      }),
    );
  }
  mac.once("close", finish);
  client.once("close", finish);
});
control.listen(cfg.hostPort, cfg.bind ?? "127.0.0.1");
ingress.listen(cfg.phonePort, cfg.bind ?? "127.0.0.1", () =>
  console.log("PaneFerry relay listening " + ingress.address().port),
);
