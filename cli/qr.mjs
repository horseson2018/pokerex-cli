// Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, EC Level L/M)
// and Unicode half-block terminal renderer for `pokerex pair`.

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const gfMul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecCount) {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor) {
      for (let i = 0; i < ecCount; i++) rem[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return rem;
}

// EC Level L table for Versions 1..16:
// [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data]
const VERSION_L = [
  null,
  [26, 7, 1, 19, 0, 0],
  [44, 10, 1, 34, 0, 0],
  [70, 15, 1, 55, 0, 0],
  [100, 20, 1, 80, 0, 0],
  [134, 26, 1, 108, 0, 0],
  [172, 18, 2, 68, 0, 0],
  [196, 20, 2, 78, 0, 0],
  [242, 24, 2, 97, 0, 0],
  [292, 30, 2, 116, 0, 0],
  [346, 18, 2, 68, 2, 69],
  [404, 20, 4, 81, 0, 0],
  [466, 24, 2, 92, 2, 93],
  [532, 26, 4, 107, 0, 0],
  [581, 30, 3, 115, 1, 116],
  [655, 22, 5, 87, 1, 88],
  [733, 24, 5, 98, 1, 99],
];

const ALIGN_POS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
];

function chooseVersion(byteLen) {
  for (let v = 1; v < VERSION_L.length; v++) {
    const [, , b1, d1, b2, d2] = VERSION_L[v];
    const dataCap = b1 * d1 + b2 * d2;
    const countBits = v <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + byteLen * 8;
    if (Math.ceil(neededBits / 8) <= dataCap) return v;
  }
  throw Error("QR code payload is too long");
}

function encodeData(bytes, version) {
  const [, ecPerBlock, b1, d1, b2, d2] = VERSION_L[version];
  const dataCap = b1 * d1 + b2 * d2;
  const bits = [];
  const push = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  push(0b0100, 4); // Byte mode
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const capBits = dataCap * 8;
  push(0, Math.min(4, capBits - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    data.push(v);
  }
  const pad = [0xec, 0x11];
  for (let i = 0; data.length < dataCap; i++) data.push(pad[i & 1]);

  const blocks = [];
  let offset = 0;
  for (let i = 0; i < b1; i++) {
    const slice = data.slice(offset, offset + d1);
    offset += d1;
    blocks.push({ data: slice, ec: rsRemainder(slice, ecPerBlock) });
  }
  for (let i = 0; i < b2; i++) {
    const slice = data.slice(offset, offset + d2);
    offset += d2;
    blocks.push({ data: slice, ec: rsRemainder(slice, ecPerBlock) });
  }
  const out = [];
  const maxData = Math.max(d1, d2);
  for (let i = 0; i < maxData; i++) {
    for (const blk of blocks) if (i < blk.data.length) out.push(blk.data[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of blocks) out.push(blk.ec[i]);
  }
  return out;
}

function bchFormat(ecBits, mask) {
  const data = (ecBits << 3) | mask;
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersion(version) {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 12);
  }
  return (version << 12) | rem;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function penalty(grid) {
  const n = grid.length;
  let score = 0;
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r][c] === grid[r][c - 1]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r][c] === grid[r - 1][c]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1])
        score += 3;
    }
  }
  let dark = 0;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (grid[r][c]) dark++;
  const pct = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export function encodeQR(text) {
  const bytes = Buffer.from(String(text), "utf8");
  const version = chooseVersion(bytes.length);
  const size = version * 4 + 17;
  const codewords = encodeData(bytes, version);

  const base = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  const setFunc = (r, c, v) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      base[r][c] = v ? 1 : 0;
      reserved[r][c] = 1;
    }
  };
  const finder = (row, col) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inside &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(row + dr, col + dc, dark);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }
  setFunc(size - 8, 8, true);

  const centers = ALIGN_POS[version];
  for (const r of centers) {
    for (const c of centers) {
      if (reserved[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark =
            Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Reserve format info cells
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = 1;
    reserved[size - 1 - i][8] = 1;
  }

  // Version info (version >= 7)
  if (version >= 7) {
    const bits = bchVersion(version);
    for (let i = 0; i < 18; i++) {
      const bit = (bits >>> i) & 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits in zigzag
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    const upward = ((size - 1 - col) >> 1) % 2 === 0;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (const c of [col, col - 1]) {
        if (reserved[r][c]) continue;
        const bit =
          bitIndex < totalBits
            ? (codewords[bitIndex >> 3] >>> (7 - (bitIndex & 7))) & 1
            : 0;
        base[r][c] = bit;
        bitIndex++;
      }
    }
  }

  // Evaluate masks and pick lowest penalty (EC Level L => ecBits = 0b01)
  let best = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const grid = base.map((row, r) =>
      row.map((v, c) => (reserved[r][c] ? v : v ^ (MASKS[m](r, c) ? 1 : 0))),
    );
    const fmt = bchFormat(0b01, m);
    for (let i = 0; i < 6; i++) {
      const bit = (fmt >>> i) & 1;
      grid[i][8] = bit;
      grid[8][size - 1 - i] = bit;
    }
    grid[7][8] = (fmt >>> 6) & 1;
    grid[8][size - 7] = (fmt >>> 6) & 1;
    grid[8][8] = (fmt >>> 7) & 1;
    grid[8][size - 8] = (fmt >>> 7) & 1;
    grid[8][7] = (fmt >>> 8) & 1;
    grid[size - 7][8] = (fmt >>> 8) & 1;
    for (let i = 9; i < 15; i++) {
      const bit = (fmt >>> i) & 1;
      grid[8][14 - i] = bit;
      grid[size - 15 + i][8] = bit;
    }
    const sc = penalty(grid);
    if (sc < bestScore) {
      bestScore = sc;
      best = grid;
    }
  }
  return best;
}

export function renderTerminalQR(text, { margin = 2 } = {}) {
  const matrix = encodeQR(text);
  const n = matrix.length;
  const total = n + margin * 2;
  const isDark = (r, c) => {
    const mr = r - margin;
    const mc = c - margin;
    if (mr < 0 || mr >= n || mc < 0 || mc >= n) return false;
    return matrix[mr][mc] === 1;
  };
  // Render with dark modules on white quiet background using half-block glyphs.
  // Use inverted colors so both dark and light terminal themes scan reliably.
  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let row = "\x1b[30;47m";
    for (let c = 0; c < total; c++) {
      const top = isDark(r, c);
      const bot = r + 1 < total ? isDark(r + 1, c) : false;
      if (top && bot) row += "█";
      else if (top && !bot) row += "▀";
      else if (!top && bot) row += "▄";
      else row += " ";
    }
    row += "\x1b[0m";
    lines.push(row);
  }
  return lines.join("\n");
}
