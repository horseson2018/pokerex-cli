import http2 from "node:http2";
import http from "node:http";
import tls from "node:tls";
import { readFileSync } from "node:fs";
import { sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const idPattern = /^[a-f0-9]{64}$/;
export function notifyRelay(cfg, notice) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({
      host: cfg.host,
      port: cfg.port,
      ca: readFileSync(cfg.ca),
      servername: cfg.servername ?? "localhost",
      minVersion: "TLSv1.3",
    });
    s.once("secureConnect", () =>
      s.write(
        "PUSH " +
          cfg.token +
          " " +
          Buffer.from(JSON.stringify(notice)).toString("base64url") +
          "\n",
      ),
    );
    s.setTimeout(5000, () => s.destroy(Error("通知连接超时")));
    let receipt = "";
    s.on("data", (b) => (receipt += b));
    s.once("end", () =>
      receipt.trim() === "OK" ? resolve() : reject(Error("投递未确认")),
    );
    s.once("error", reject);
  });
}
export class NotificationProvider {
  constructor(cfg, dbPath) {
    this.cfg = cfg;
    this.db = new DatabaseSync(dbPath);
    this.inFlight = new Map();
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS delivered(event TEXT PRIMARY KEY,at INTEGER)",
    );
  }
  async deliver(n) {
    if (!idPattern.test(n.event) || !/^([a-f0-9]{32,256})$/.test(n.token))
      throw Error("通知格式无效");
    if (this.db.prepare("SELECT 1 FROM delivered WHERE event=?").get(n.event))
      return;
    if (this.inFlight.has(n.event)) return this.inFlight.get(n.event);
    const task = this.send(n)
      .then(() =>
        this.db
          .prepare("INSERT OR IGNORE INTO delivered VALUES(?,?)")
          .run(n.event, Date.now()),
      )
      .finally(() => this.inFlight.delete(n.event));
    this.inFlight.set(n.event, task);
    return task;
  }
  async send({ token, event, completed }) {
    const payload = {
      aps: {
        alert: completed === true ? "有一个会话已完成" : "有一个会话需要处理",
        sound: "default",
      },
      event,
    };
    if (this.cfg.notifySocket)
      return new Promise((resolve, reject) => {
        const req = http.request(
          { socketPath: this.cfg.notifySocket, path: "/", method: "POST" },
          (r) => {
            r.resume();
            r.statusCode === 200
              ? resolve()
              : reject(Error("通知接收器不可用"));
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ event, payload }));
      });
    const cfg = this.cfg.apns;
    if (!cfg) throw Error("未配置推送服务");
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const header = enc({ alg: "ES256", kid: cfg.keyID }),
      claims = enc({ iss: cfg.teamID, iat: Math.floor(Date.now() / 1000) });
    const data = header + "." + claims;
    const jwt =
      data +
      "." +
      sign("sha256", Buffer.from(data), {
        key: readFileSync(cfg.keyFile),
        dsaEncoding: "ieee-p1363",
      }).toString("base64url");
    const client = http2.connect(
      cfg.production
        ? "https://api.push.apple.com"
        : "https://api.sandbox.push.apple.com",
    );
    try {
      await new Promise((resolve, reject) => {
        client.once("error", reject);
        const req = client.request({
          ":method": "POST",
          ":path": "/3/device/" + token,
          "apns-topic": cfg.topic,
          "apns-push-type": "alert",
          "apns-collapse-id": event,
          authorization: "bearer " + jwt,
        });
        let code;
        req.on("response", (h) => (code = h[":status"]));
        req.on("error", reject);
        req.on("data", () => {});
        req.on("end", () =>
          code === 200 ? resolve() : reject(Error("APNs 未接受")),
        );
        req.setTimeout(8000, () => req.destroy(Error("投递超时")));
        req.end(JSON.stringify(payload));
      });
    } finally {
      client.destroy();
    }
  }
}
