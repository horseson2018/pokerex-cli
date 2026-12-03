import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

const maxBytes = 4 * 1024 * 1024;
const retention = 7 * 24 * 60 * 60 * 1000;
const formats = new Map([
  [
    "image/jpeg",
    { ext: "jpg", matches: (b) => b.toString("hex", 0, 3) === "ffd8ff" },
  ],
  [
    "image/png",
    { ext: "png", matches: (b) => b.toString("hex", 0, 4) === "89504e47" },
  ],
  [
    "image/webp",
    {
      ext: "webp",
      matches: (b) =>
        b.toString("latin1", 0, 4) === "RIFF" &&
        b.toString("latin1", 8, 12) === "WEBP",
    },
  ],
  [
    "image/gif",
    {
      ext: "gif",
      matches: (b) => ["GIF87a", "GIF89a"].includes(b.toString("latin1", 0, 6)),
    },
  ],
]);
const fail = (message) => Object.assign(Error(message), { definite: true });

function privateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory()) throw fail("附件目录无效");
  if ((stat.mode & 0o777) !== 0o700) chmodSync(path, 0o700);
}

function prune(dir, cutoff) {
  for (const name of readdirSync(dir)) {
    try {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        prune(path, cutoff);
        if (stat.mtimeMs < cutoff) rmdirSync(path);
      } else if (stat.mtimeMs < cutoff) unlinkSync(path);
    } catch {
      // A busy file or nonempty directory can be retried on the next upload.
    }
  }
}

export function saveAttachment({
  stateDir,
  store,
  deviceId,
  name,
  mime,
  data,
  file = false,
}) {
  const format = formats.get(mime);
  const document = file && mime === "application/octet-stream";
  if (!document && !format) throw fail("不支持的附件类型");
  if (
    typeof data !== "string" ||
    (!document && !data.length) ||
    data.length > 4 * Math.ceil(maxBytes / 3)
  )
    throw fail("附件为空或超过 4 MB");
  const bytes = Buffer.from(data, "base64");
  if ((!document && !bytes.length) || bytes.length > maxBytes)
    throw fail("附件为空或超过 4 MB");
  if (bytes.toString("base64") !== data) throw fail("附件 Base64 无效");
  if (format && !format.matches(bytes)) throw fail("图片格式与声明类型不符");

  const createdAt = Date.now();
  const root = resolve(stateDir, "attachments");
  privateDir(root);
  try {
    prune(root, createdAt - retention);
  } catch {} // Cleanup is best effort.
  const day = join(root, new Date(createdAt).toISOString().slice(0, 10));
  privateDir(day);
  const id = randomUUID();
  const safeName =
    typeof name === "string"
      ? basename(name.replaceAll("\\", "/"))
          .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "")
          .trim()
          .replace(/^\.+/, "")
          .slice(0, 180)
      : "";
  let filename = id + "." + (format?.ext ?? "bin");
  let folder = day;
  if (document) {
    folder = join(day, id);
    privateDir(folder);
    if (safeName && Buffer.byteLength(safeName) <= 255) filename = safeName;
  }
  const path = join(folder, filename);
  const result = {
    id,
    path,
    name: safeName || filename,
    mime,
    size: bytes.length,
  };
  writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
  try {
    store.set("attachment:" + id, { ...result, deviceId, createdAt });
  } catch (error) {
    unlinkSync(path);
    throw error;
  }
  return result;
}

export function resolveAttachments(store, deviceId, ids, allowFiles = false) {
  if (ids == null) return [];
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 4)
    throw fail("每次可附 1 到 4 个附件");
  return Array.from(ids, (id) => {
    const rec = typeof id === "string" && store.get("attachment:" + id);
    if (!rec || rec.deviceId !== deviceId || (!allowFiles && !formats.has(rec.mime)) || !existsSync(rec.path))
      throw fail("附件无效或已过期");
    return rec.path;
  });
}

export function terminalAttachmentLine(store, deviceId, ids, text) {
  if (!Array.isArray(ids) || typeof text !== "string") throw fail("无效终端输入");
  const paths = resolveAttachments(store, deviceId, ids, true).map((path) => {
    if (/[\p{Cc}\u2028\u2029]/u.test(path)) throw fail("无效附件路径");
    return /^[a-zA-Z0-9_./-]+$/.test(path) ? path : "'" + path.replaceAll("'", "'\\''") + "'";
  });
  return [...(text ? [text] : []), ...paths].join(" ");
}
