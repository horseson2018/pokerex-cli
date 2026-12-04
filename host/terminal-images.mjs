import { basename } from "node:path";
import { extractLocalImagePaths, inspectImageBuffer } from "./media.mjs";

const MAX_INLINE_VT_IMAGES = 16;

// Parse raw Kitty Graphics (APC \x1b_G...) and iTerm2 OSC 1337 inline images
// when present in a VT stream. Tracks cursor row/col to place each image.
export function parseVtGraphics(vt, columns = 80, rows = 24) {
  if (typeof vt !== "string" || (!vt.includes("\x1b_G") && !vt.includes("1337;File="))) {
    return [];
  }
  const results = [];
  const kittyPending = new Map();
  let curRow = 0;
  let curCol = 0;
  let i = 0;
  const len = vt.length;

  const pushImage = (buf, meta) => {
    if (!buf || !buf.length || results.length >= MAX_INLINE_VT_IMAGES) return;
    const info = inspectImageBuffer(buf);
    if (!info) return;
    const imgCols = Number.isFinite(meta.cols) && meta.cols > 0
      ? Math.min(columns, Math.round(meta.cols))
      : Math.min(columns - curCol, 28);
    let imgRows = Number.isFinite(meta.rows) && meta.rows > 0
      ? Math.min(rows, Math.round(meta.rows))
      : 0;
    if (!imgRows) {
      const ratio = info.width && info.height ? info.height / info.width : 0.75;
      imgRows = Math.max(3, Math.min(18, Math.round((imgCols * 0.5) * ratio)));
    }
    results.push({
      row: Math.max(0, Math.min(Math.max(0, rows - 1), curRow)),
      col: Math.max(0, Math.min(Math.max(0, columns - 1), curCol)),
      cols: Math.max(4, imgCols),
      rows: Math.max(2, imgRows),
      buffer: buf,
      name: meta.name || "terminal-image.png",
      mode: "overlay",
    });
  };

  while (i < len) {
    const ch = vt.charCodeAt(i);
    if (ch === 0x0a) {
      curRow++;
      curCol = 0;
      i++;
      continue;
    }
    if (ch === 0x0d) {
      curCol = 0;
      i++;
      continue;
    }
    if (ch !== 0x1b) {
      curCol = Math.min(columns, curCol + 1);
      i++;
      continue;
    }
    // ESC sequence
    const next = vt[i + 1];
    // Kitty APC: \x1b_G<params>;<payload>\x1b\\
    if (next === "_" && vt[i + 2] === "G") {
      const st = vt.indexOf("\x1b\\", i + 3);
      if (st < 0) break;
      const body = vt.slice(i + 3, st);
      i = st + 2;
      const semi = body.indexOf(";");
      const header = semi >= 0 ? body.slice(0, semi) : body;
      const payload = semi >= 0 ? body.slice(semi + 1) : "";
      const params = Object.create(null);
      for (const pair of header.split(",")) {
        const eq = pair.indexOf("=");
        if (eq > 0) params[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
      const action = params.a || (kittyPending.size ? "T" : "T");
      const id = params.i || "_default";
      const more = params.m === "1";
      const existing = kittyPending.get(id);
      if (existing) {
        existing.chunks.push(payload);
        if (!more) {
          kittyPending.delete(id);
          if (existing.format === "100" && (existing.action === "T" || existing.action === "t")) {
            const buf = Buffer.from(existing.chunks.join(""), "base64");
            pushImage(buf, { cols: existing.cols, rows: existing.rows });
          }
        }
      } else if (action === "T" || action === "t") {
        const entry = {
          action,
          format: params.f || "100",
          cols: Number(params.c) || 0,
          rows: Number(params.r) || 0,
          chunks: payload ? [payload] : [],
        };
        if (more) {
          kittyPending.set(id, entry);
        } else if (entry.format === "100" && payload) {
          const buf = Buffer.from(payload, "base64");
          pushImage(buf, { cols: entry.cols, rows: entry.rows });
        }
      }
      continue;
    }
    // OSC: \x1b]...(\x07 or \x1b\\)
    if (next === "]") {
      const bel = vt.indexOf("\x07", i + 2);
      const st = vt.indexOf("\x1b\\", i + 2);
      let end = -1;
      let step = 0;
      if (bel >= 0 && (st < 0 || bel < st)) {
        end = bel;
        step = 1;
      } else if (st >= 0) {
        end = st;
        step = 2;
      }
      if (end < 0) break;
      const osc = vt.slice(i + 2, end);
      i = end + step;
      if (osc.startsWith("1337;File=")) {
        const colon = osc.indexOf(":", 10);
        if (colon > 10) {
          const metaStr = osc.slice(10, colon);
          const b64 = osc.slice(colon + 1);
          const params = Object.create(null);
          for (const pair of metaStr.split(";")) {
            const eq = pair.indexOf("=");
            if (eq > 0) params[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
          if (params.inline === "1" && b64) {
            let name = "terminal-image.png";
            if (params.name) {
              try {
                const decoded = Buffer.from(params.name, "base64").toString("utf8").trim();
                if (decoded) name = basename(decoded);
              } catch {}
            }
            const parseCells = (v) => (/^\d+$/.test(v || "") ? Number(v) : 0);
            const buf = Buffer.from(b64, "base64");
            pushImage(buf, {
              name,
              cols: parseCells(params.width),
              rows: parseCells(params.height),
            });
          }
        }
      }
      continue;
    }
    // CSI cursor movement: \x1b[...<final>
    if (next === "[") {
      let j = i + 2;
      while (j < len && vt.charCodeAt(j) < 0x40) j++;
      const final = vt[j] || "";
      const params = vt.slice(i + 2, j);
      i = j + 1;
      if (final === "H" || final === "f") {
        const [rStr, cStr] = params.split(";");
        curRow = Math.max(0, (Number(rStr) || 1) - 1);
        curCol = Math.max(0, (Number(cStr) || 1) - 1);
      } else if (final === "J" && (params === "2" || params === "3")) {
        curRow = 0;
        curCol = 0;
      }
      continue;
    }
    i += 2;
  }

  return results;
}

function rowText(spans) {
  if (!Array.isArray(spans)) return typeof spans === "string" ? spans : "";
  return spans.map((s) => s.text || "").join("");
}

function isBlankRow(text) {
  return !text || /^[\s│┃]*$/.test(text);
}

function computeAspectRows(cols, width, height, maxRows = 14) {
  // Terminal cells are roughly 1:2 (width:height).
  const ratio = width && height ? height / width : 0.75;
  return Math.max(4, Math.min(maxRows, Math.round(cols * 0.5 * ratio)));
}

function computeAspectCols(rows, width, height, maxCols) {
  const ratio = width && height ? width / height : 1.25;
  return Math.max(6, Math.min(maxCols, Math.round(rows * 2 * ratio)));
}

// Anchor both VT-parsed graphics and session-known / screen-referenced images
// directly onto the terminal grid coordinates for native in-place rendering.
export function anchorTerminalImages({
  frame,
  vtGraphics = [],
  turns = [],
  cwd = "",
  allowedRoots = [],
  deviceId,
  media,
}) {
  if (!frame || !Array.isArray(frame.lines) || !deviceId || !media) return [];
  const placements = [];
  const placedMediaIds = new Set();
  const colsMax = Math.max(8, frame.columns || 80);

  // 1. Direct Kitty / OSC 1337 images extracted from raw VT stream.
  for (let idx = 0; idx < vtGraphics.length; idx++) {
    const g = vtGraphics[idx];
    const ref = media.registerBuffer(deviceId, g.buffer, { name: g.name });
    if (!ref) continue;
    placedMediaIds.add(ref.id);
    placements.push({
      id: `vt-${idx}-${ref.id}`,
      mediaId: ref.id,
      name: ref.name,
      mime: ref.mime,
      row: g.row,
      col: g.col,
      cols: g.cols,
      rows: g.rows,
      ...(ref.width ? { width: ref.width, height: ref.height } : {}),
      mode: "overlay",
    });
  }

  // 2. Collect candidate images from recent turns (newest first) + visible screen lines.
  const candidates = [];
  const seenKeys = new Set();
  const addCandidate = (ref, matchTerms = []) => {
    if (!ref?.id || ref.id.startsWith("pending_") || seenKeys.has(ref.id)) return;
    seenKeys.add(ref.id);
    candidates.push({
      ref,
      terms: [...new Set([ref.name, ref.sourcePath, ...matchTerms].filter(Boolean))],
    });
  };

  for (let ti = turns.length - 1; ti >= 0; ti--) {
    const items = turns[ti]?.items ?? [];
    for (let ii = items.length - 1; ii >= 0; ii--) {
      const item = items[ii];
      for (const img of item.images ?? []) {
        if (img.status && img.status !== "completed") continue;
        addCandidate(img, [img.sourcePath ? basename(img.sourcePath) : ""]);
      }
    }
  }

  const texts = frame.lines.map(rowText);
  // Also discover any local image file paths printed directly in the terminal
  // (e.g., plain shell or non-bound agent printing /path/to/output.png).
  for (let y = 0; y < texts.length; y++) {
    const joined = y + 1 < texts.length ? texts[y].trimEnd() + texts[y + 1].trimStart() : texts[y];
    const found = extractLocalImagePaths(texts[y], cwd, allowedRoots);
    if (!found.length && joined !== texts[y]) {
      found.push(...extractLocalImagePaths(joined, cwd, allowedRoots));
    }
    for (const f of found) {
      const ref = media.registerPath(deviceId, f.path, {
        name: f.name,
        sourcePath: f.sourcePath,
      });
      if (ref) addCandidate(ref, [f.path, f.name]);
    }
  }

  if (!candidates.length) return placements;

  const usedRows = new Set();
  for (const candidate of candidates) {
    if (placements.length >= MAX_INLINE_VT_IMAGES) break;
    if (placedMediaIds.has(candidate.ref.id)) continue;

    // Find the bottom-most terminal row referencing this image (handling wrapped filenames).
    let matchRow = -1;
    for (let y = texts.length - 1; y >= 0; y--) {
      if (usedRows.has(y)) continue;
      const line = texts[y];
      const next = y + 1 < texts.length ? texts[y + 1] : "";
      const unwrapped = line.trimEnd() + next.trimStart();
      const hit = candidate.terms.some((term) => {
        if (!term || term.length < 4) return false;
        return line.includes(term) || unwrapped.includes(term);
      });
      if (hit) {
        matchRow = y;
        break;
      }
    }
    if (matchRow < 0) continue;

    // Check if Rex left a blank Kitty placeholder block (>= 3 blank rows) right above matchRow.
    let blankEnd = matchRow - 1;
    // Allow 1 short caption/border line between image and filename mention.
    if (blankEnd >= 0 && !isBlankRow(texts[blankEnd]) && blankEnd - 1 >= 0 && isBlankRow(texts[blankEnd - 1])) {
      blankEnd -= 1;
    }
    let blankStart = blankEnd;
    while (blankStart >= 0 && isBlankRow(texts[blankStart])) blankStart--;
    blankStart++;
    const blankCount = blankEnd >= blankStart ? blankEnd - blankStart + 1 : 0;

    placedMediaIds.add(candidate.ref.id);
    usedRows.add(matchRow);
    const { ref } = candidate;

    if (blankCount >= 3) {
      const col = Math.min(2, Math.max(0, colsMax - 6));
      const imgRows = Math.min(blankCount, 20);
      const imgCols = computeAspectCols(imgRows, ref.width, ref.height, colsMax - col - 1);
      placements.push({
        id: `slot-${blankStart}-${ref.id}`,
        mediaId: ref.id,
        name: ref.name,
        mime: ref.mime,
        row: blankStart,
        col,
        cols: imgCols,
        rows: imgRows,
        ...(ref.width ? { width: ref.width, height: ref.height } : {}),
        mode: "overlay",
      });
    } else {
      // No blank Kitty slot: tell GridCanvas to insert inline vertical space right below matchRow!
      const col = Math.min(2, Math.max(0, colsMax - 8));
      const imgCols = Math.min(colsMax - col - 2, 32);
      const imgRows = computeAspectRows(imgCols, ref.width, ref.height, 14);
      placements.push({
        id: `inline-${matchRow}-${ref.id}`,
        mediaId: ref.id,
        name: ref.name,
        mime: ref.mime,
        row: matchRow,
        col,
        cols: Math.max(6, imgCols),
        rows: imgRows,
        ...(ref.width ? { width: ref.width, height: ref.height } : {}),
        mode: "inline",
      });
    }
  }

  return placements;
}
