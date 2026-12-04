import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const fail = (message) => Object.assign(Error(message), { definite: true });

const MAX_FULL_BYTES = 12 * 1024 * 1024;
const THUMB_DIRECT_BYTES = 180 * 1024;
const THUMB_MAX_DIM = 960;
const MAX_ENTRIES_PER_DEVICE = 256;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

export function inspectImageBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return {
      mime: "image/png",
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i++];
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) continue;
      if (i + 1 >= buf.length) break;
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2 || i + segLen > buf.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        return {
          mime: "image/jpeg",
          height: buf.readUInt16BE(i + 3),
          width: buf.readUInt16BE(i + 5),
        };
      }
      i += segLen;
    }
    return { mime: "image/jpeg" };
  }
  // GIF: GIF87a / GIF89a
  if (
    buf.length >= 10 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return {
      mime: "image/gif",
      width: buf.readUInt16LE(6),
      height: buf.readUInt16LE(8),
    };
  }
  // WebP: RIFF....WEBP
  if (
    buf.length >= 30 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { mime: "image/webp", width, height };
    }
    if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return {
        mime: "image/webp",
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff,
      };
    }
    if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return {
        mime: "image/webp",
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      };
    }
    return { mime: "image/webp" };
  }
  return null;
}

function inspectImageFile(filePath) {
  let fd;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size < 12 || st.size > MAX_FULL_BYTES) return null;
    fd = openSync(filePath, "r");
    const sampleSize = Math.min(st.size, 65536);
    const buf = Buffer.allocUnsafe(sampleSize);
    const bytesRead = readSync(fd, buf, 0, sampleSize, 0);
    const info = inspectImageBuffer(buf.subarray(0, bytesRead));
    if (!info) return null;
    return { ...info, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function withinAnyRoot(filePath, roots) {
  if (!roots?.length) return true;
  let realFile;
  try {
    realFile = realpathSync(filePath);
  } catch {
    return false;
  }
  for (const root of roots) {
    if (!root) continue;
    try {
      const realRoot = realpathSync(root);
      const rel = relative(realRoot, realFile);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return true;
    } catch {}
  }
  return false;
}

export function extractLocalImagePaths(text, cwd, allowedRoots = []) {
  if (typeof text !== "string" || !text) return [];
  const results = [];
  const seen = new Set();
  const roots = [
    cwd,
    tmpdir(),
    "/tmp",
    "/private/tmp",
    ...allowedRoots,
  ].filter(Boolean);

  const consider = (rawTarget, sourcePath = rawTarget) => {
    if (typeof rawTarget !== "string") return;
    let candidate = rawTarget.trim().replace(/^<|>$/g, "");
    if (!candidate || /^https?:\/\//i.test(candidate) || candidate.startsWith("data:")) return;
    if (candidate.startsWith("file://")) {
      try {
        candidate = fileURLToPath(candidate);
      } catch {
        return;
      }
    }
    // Strip trailing query/fragment if any
    const cleaned = candidate.replace(/[?#].*$/, "");
    if (!IMAGE_EXT_RE.test(cleaned)) return;
    const full = isAbsolute(cleaned) ? cleaned : cwd ? resolve(cwd, cleaned) : "";
    if (!full || seen.has(full)) return;
    if (!existsSync(full) || !withinAnyRoot(full, roots)) return;
    if (!inspectImageFile(full)) return;
    seen.add(full);
    results.push({ path: full, name: basename(full), sourcePath: rawTarget.trim() });
  };

  // Markdown images and links: ![alt](target) or [label](target)
  const mdRe = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
  for (const match of text.matchAll(mdRe)) {
    consider(match[1], match[1]);
  }
  // Bare or backticked absolute paths ending with image extensions
  const bareRe = /(?:^|[\s`"'(])((?:file:\/\/)?\/[^\s`"'()<>]+?\.(?:png|jpe?g|webp|gif))(?=$|[\s`"'()<>.,;:])/gi;
  for (const match of text.matchAll(bareRe)) {
    consider(match[1], match[1]);
  }
  return results;
}

function readCodexSqliteImage(codexRoot, threadId, itemId) {
  if (!codexRoot || !threadId || !itemId) return null;
  const dbPath = join(codexRoot, "thread_history_1.sqlite");
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("pragma query_only=on; pragma trusted_schema=off");
    const row = db
      .prepare("select item_json from thread_items where thread_id=? and item_id=? limit 1")
      .get(threadId, itemId);
    if (!row?.item_json) return null;
    const item = JSON.parse(row.item_json);
    if (typeof item?.result !== "string" || !item.result) return null;
    const buf = Buffer.from(item.result, "base64");
    const info = inspectImageBuffer(buf);
    if (!info) return null;
    return { buf, info, transparent: item.transparentBackground === true };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export class MediaRegistry {
  constructor({ cacheDir = join(tmpdir(), "pokerex-media-cache"), codexRoot = "" } = {}) {
    this.cacheDir = cacheDir;
    this.codexRoot = codexRoot;
    this.byDevice = new Map();
    this.keyIndex = new Map();
    mkdirSync(this.cacheDir, { recursive: true });
  }

  _deviceMap(deviceId) {
    let map = this.byDevice.get(deviceId);
    if (!map) {
      map = new Map();
      this.byDevice.set(deviceId, map);
    }
    return map;
  }

  _keyMap(deviceId) {
    let map = this.keyIndex.get(deviceId);
    if (!map) {
      map = new Map();
      this.keyIndex.set(deviceId, map);
    }
    return map;
  }

  _upsert(deviceId, sourceKey, entry) {
    const map = this._deviceMap(deviceId);
    const keys = this._keyMap(deviceId);
    let id = keys.get(sourceKey);
    if (id && map.has(id)) {
      const merged = { ...map.get(id), ...entry, id };
      map.delete(id);
      map.set(id, merged);
      return merged;
    }
    id = "m_" + createHash("sha256").update(deviceId + "|" + sourceKey).digest("hex").slice(0, 16);
    const stored = { ...entry, id, sourceKey };
    map.set(id, stored);
    keys.set(sourceKey, id);
    while (map.size > MAX_ENTRIES_PER_DEVICE) {
      const oldest = map.keys().next().value;
      const oldEntry = map.get(oldest);
      map.delete(oldest);
      if (oldEntry?.sourceKey) keys.delete(oldEntry.sourceKey);
    }
    return stored;
  }

  registerPath(deviceId, filePath, meta = {}) {
    if (!deviceId) return null;
    const cleanPath = typeof filePath === "string" && filePath ? filePath : "";
    let real = "";
    let info = null;
    if (cleanPath && existsSync(cleanPath)) {
      try {
        real = realpathSync(cleanPath);
        info = inspectImageFile(real);
      } catch {}
    }
    const fallback = meta.codexFallback;
    if (!info && !fallback) {
      if (meta.status && meta.status !== "completed") {
        // Still-generating or failed imageGeneration without a file yet.
        return {
          id: "pending_" + (meta.itemId || randomBytes(6).toString("hex")),
          name: meta.name || (cleanPath ? basename(cleanPath) : "image.png"),
          mime: "image/png",
          status: meta.status,
          ...(meta.prompt ? { prompt: meta.prompt } : {}),
        };
      }
      return null;
    }
    const sourceKey = real
      ? "file:" + real
      : "codex:" + fallback.thread + ":" + fallback.itemId;
    const name = meta.name || (real ? basename(real) : cleanPath ? basename(cleanPath) : "image.png");
    const entry = this._upsert(deviceId, sourceKey, {
      kind: real ? "file" : "codex",
      path: real || cleanPath,
      name,
      mime: info?.mime || "image/png",
      width: info?.width,
      height: info?.height,
      transparent: meta.transparent === true,
      codexFallback: fallback,
    });
    return {
      id: entry.id,
      name: entry.name,
      mime: entry.mime,
      ...(entry.width ? { width: entry.width, height: entry.height } : {}),
      ...(meta.status ? { status: meta.status } : {}),
      ...(meta.prompt ? { prompt: meta.prompt } : {}),
      ...(meta.sourcePath ? { sourcePath: meta.sourcePath } : {}),
    };
  }

  registerBuffer(deviceId, buf, meta = {}) {
    if (!deviceId) return null;
    const info = inspectImageBuffer(buf);
    if (!info || buf.length > MAX_FULL_BYTES) return null;
    const hash = createHash("sha256").update(buf).digest("hex");
    const ext = info.mime === "image/jpeg" ? ".jpg" : info.mime === "image/webp" ? ".webp" : info.mime === "image/gif" ? ".gif" : ".png";
    const filePath = join(this.cacheDir, "inline-" + hash.slice(0, 24) + ext);
    if (!existsSync(filePath)) {
      try {
        writeFileSync(filePath, buf, { mode: 0o600 });
      } catch {}
    }
    const entry = this._upsert(deviceId, "inline:" + hash, {
      kind: "file",
      path: filePath,
      name: meta.name || "terminal-" + hash.slice(0, 8) + ext,
      mime: info.mime,
      width: info.width,
      height: info.height,
      transparent: info.mime === "image/png",
    });
    return {
      id: entry.id,
      name: entry.name,
      mime: entry.mime,
      ...(entry.width ? { width: entry.width, height: entry.height } : {}),
    };
  }

  async _thumbFromFile(srcPath, sourceInfo, transparent) {
    if (
      sourceInfo.size <= THUMB_DIRECT_BYTES &&
      (!sourceInfo.width || Math.max(sourceInfo.width, sourceInfo.height) <= THUMB_MAX_DIM)
    ) {
      return { buf: readFileSync(srcPath), mime: sourceInfo.mime, width: sourceInfo.width, height: sourceInfo.height };
    }
    const fmt = transparent ? "png" : "jpeg";
    const ext = transparent ? ".png" : ".jpg";
    const key = createHash("sha256")
      .update(`${srcPath}|${sourceInfo.mtimeMs}|${sourceInfo.size}|${fmt}|${THUMB_MAX_DIM}`)
      .digest("hex")
      .slice(0, 24);
    const outPath = join(this.cacheDir, "thumb-" + key + ext);
    if (!existsSync(outPath)) {
      const tmpOut = outPath + "." + randomBytes(4).toString("hex") + ext;
      try {
        const args = ["-Z", String(THUMB_MAX_DIM), "-s", "format", fmt];
        if (fmt === "jpeg") args.push("-s", "formatOptions", "82");
        args.push(srcPath, "--out", tmpOut);
        await execFileAsync("/usr/bin/sips", args, { timeout: 10000 });
        const produced = readFileSync(tmpOut);
        writeFileSync(outPath, produced, { mode: 0o600 });
      } catch {
        // Fallback to original file if sips is unavailable or fails.
        const raw = readFileSync(srcPath);
        return { buf: raw, mime: sourceInfo.mime, width: sourceInfo.width, height: sourceInfo.height };
      } finally {
        try {
          unlinkSync(tmpOut);
        } catch {}
      }
    }
    const thumbBuf = readFileSync(outPath);
    const thumbInfo = inspectImageBuffer(thumbBuf) || { mime: fmt === "png" ? "image/png" : "image/jpeg" };
    return {
      buf: thumbBuf,
      mime: thumbInfo.mime,
      width: thumbInfo.width ?? sourceInfo.width,
      height: thumbInfo.height ?? sourceInfo.height,
    };
  }

  async read(deviceId, mediaId, variant = "thumb") {
    if (typeof mediaId !== "string" || !/^m_[a-f0-9]{16}$/.test(mediaId)) {
      throw fail("图片标识无效");
    }
    if (variant !== "thumb" && variant !== "full") {
      throw fail("无效的图片规格");
    }
    const entry = this.byDevice.get(deviceId)?.get(mediaId);
    if (!entry) throw fail("图片不可用或已过期");

    let srcPath = entry.path && existsSync(entry.path) ? entry.path : "";
    let info = srcPath ? inspectImageFile(srcPath) : null;
    let transparent = entry.transparent;

    if (!info && entry.codexFallback) {
      const restored = readCodexSqliteImage(
        this.codexRoot,
        entry.codexFallback.thread,
        entry.codexFallback.itemId,
      );
      if (restored) {
        const ext = restored.info.mime === "image/jpeg" ? ".jpg" : ".png";
        const materialized = join(this.cacheDir, "codex-" + entry.id + ext);
        writeFileSync(materialized, restored.buf, { mode: 0o600 });
        srcPath = materialized;
        info = { ...restored.info, size: restored.buf.length, mtimeMs: Date.now() };
        transparent = restored.transparent;
      }
    }
    if (!info || !srcPath) throw fail("图片文件已不存在");

    if (variant === "thumb") {
      const thumb = await this._thumbFromFile(srcPath, info, transparent);
      return {
        id: mediaId,
        name: entry.name,
        mime: thumb.mime,
        ...(thumb.width ? { width: thumb.width, height: thumb.height } : {}),
        data: thumb.buf.toString("base64"),
      };
    }

    const fullBuf = readFileSync(srcPath);
    if (fullBuf.length > MAX_FULL_BYTES) throw fail("图片过大");
    return {
      id: mediaId,
      name: entry.name,
      mime: info.mime,
      ...(info.width ? { width: info.width, height: info.height } : {}),
      data: fullBuf.toString("base64"),
    };
  }
}
