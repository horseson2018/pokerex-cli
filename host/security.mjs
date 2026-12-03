import { spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { X509Certificate, createHash, randomBytes } from "node:crypto";

export const hexHash = (b) => createHash("sha256").update(b).digest("hex");
export function credentials(dir, lab) {
  const cert = join(dir, "host.crt"),
    stored = join(dir, "host.key");
  const account = "tls-" + hexHash(dir).slice(0, 20);
  const keytool = process.env.PANEFERRY_KEYTOOL;
  if (!lab && !keytool)
    throw Error("正式模式需要 Keychain helper，请以 scripts/start-mac.sh 启动");
  function keychain(action, data) {
    const p = spawnSync(keytool, [action, account], { input: data });
    if (p.status !== 0) throw Error("无法访问 Mac 钥匙串");
    return p.stdout;
  }
  let key;
  if (existsSync(cert)) {
    key = lab ? readFileSync(stored) : keychain("get");
  } else {
    const temp = mkdtempSync(join(tmpdir(), "paneferry-tls-"));
    try {
      const k = join(temp, "key"),
        c = join(temp, "cert");
      const p = spawnSync("openssl", [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-days",
        "730",
        "-keyout",
        k,
        "-out",
        c,
        "-subj",
        "/CN=PaneFerry Mac",
      ]);
      if (p.status !== 0) throw Error("OpenSSL 创建设备身份失败");
      key = readFileSync(k);
      if (lab) writeFileSync(stored, key, { mode: 0o600 });
      else keychain("set", key);
      writeFileSync(cert, readFileSync(c), { mode: 0o600 });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  const pem = readFileSync(cert);
  return { key, cert: pem, pin: hexHash(new X509Certificate(pem).raw) };
}
export function peer(req) {
  const raw = req.socket.getPeerCertificate()?.raw;
  if (!raw) return null;
  return hexHash(raw);
}
export function invitation(mac, base, pin, remote) {
  return {
    v: 1,
    mac,
    url: base,
    pin,
    remote: remote ?? "",
    token: randomBytes(24).toString("base64url"),
    expires: Date.now() + 120000,
  };
}
