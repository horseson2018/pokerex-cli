import { readFileSync } from "node:fs";
import { CellFlags } from "ghostty-web";

// All panes share compiled instructions; each pooled entry owns its WASM memory.
const module = new WebAssembly.Module(
  readFileSync(new URL(import.meta.resolve("ghostty-web/ghostty-vt.wasm"))),
);
const palette = [
  0x121212, 0xcd3131, 0x0dbc79, 0xe5e510, 0x2472c8, 0xbc3fbc, 0x11a8cd,
  0xe5e5e5, 0x666666, 0xf14c4c, 0x23d18b, 0xf5f543, 0x3b8eea, 0xd670d6,
  0x29b8db, 0xffffff,
];
const paletteIndex = new Map(palette.map((rgb, index) => [rgb, String(index)]));
function color(bytes, offset, fallback) {
  const rgb =
    (bytes.getUint8(offset) << 16) |
    (bytes.getUint8(offset + 1) << 8) |
    bytes.getUint8(offset + 2);
  if (rgb === fallback) return "";
  return paletteIndex.get(rgb) ?? "#" + rgb.toString(16).padStart(6, "0");
}

// ghostty-web 0.4.0 publishes a 16-byte GhosttyCell ABI. Its high-level
// getViewport() decodes the capacity; here the native return count bounds every read.
const cellSize = 16;
function createRenderer(columns, rows, pooled = false) {
  const count = columns * rows;
  if (
    !Number.isSafeInteger(columns) ||
    !Number.isSafeInteger(rows) ||
    rows <= 0 ||
    columns <= 0 ||
    !Number.isSafeInteger(count) ||
    count > 4 * 1024 * 1024
  )
    throw Error("无效终端尺寸");
  const vm = new WebAssembly.Instance(module, { env: { log() {} } }).exports;
  const allocate = (bytes) => {
    const ptr = vm.ghostty_wasm_alloc_u8_array(bytes);
    if (!ptr) throw Error("终端快照内存不足");
    return ptr;
  };
  const config = new Uint32Array([0, 0xffffff, 0, 0, ...palette]);
  const configPtr = allocate(config.byteLength);
  new Uint8Array(vm.memory.buffer, configPtr, config.byteLength).set(
    new Uint8Array(config.buffer),
  );
  const output = allocate(count * cellSize);
  const glyph = allocate(256 * 4);
  const term = vm.ghostty_terminal_new_with_config(columns, rows, configPtr);
  if (!term) throw Error("终端快照初始化失败");
  // RIS in this ABI does not restore every parser mode (e.g. grapheme
  // clustering). A pooled VM restores its empty terminal and allocator image.
  // The only mutable WASM global in 0.4.0 is the call stack pointer, balanced
  // when a native call returns. Trapped instances are discarded by the pool.
  const inputCapacity = pooled ? 65536 : 0;
  const inputScratch = pooled ? allocate(inputCapacity) : 0;
  if (pooled) vm.ghostty_render_state_update(term);
  const baseline = pooled ? new Uint8Array(vm.memory.buffer).slice() : null;
  let used = false;
  let prefix = "",
    historyImage,
    firstHistoryBytes;
  function write(text) {
    const input = Buffer.from(text);
    if (!input.length) return;
    const ptr =
      input.length <= inputCapacity ? inputScratch : allocate(input.length);
    try {
      new Uint8Array(vm.memory.buffer, ptr, input.length).set(input);
      vm.ghostty_terminal_write(term, ptr, input.length);
    } finally {
      if (ptr !== inputScratch)
        vm.ghostty_wasm_free_u8_array(ptr, input.length);
    }
  }
  function render(text) {
    if (pooled) {
      // Rex format includes scrollback. Checkpoint a stable history prefix at
      // a line boundary, so changing the viewport of a large pane neither
      // replays its entire history nor repeatedly grows the WASM heap.
      if (prefix && !(typeof text === "string" && text.startsWith(prefix))) {
        prefix = "";
        historyImage = undefined;
      }
      if (used) new Uint8Array(vm.memory.buffer).set(historyImage ?? baseline);
      used = true;
      if (
        typeof text === "string" &&
        text.length - prefix.length > 2 * inputCapacity
      ) {
        let end = text.lastIndexOf("\n", text.length - 8192) + 1;
        if (end <= prefix.length) {
          end = text.length - 8192;
          if (/[\uDC00-\uDFFF]/.test(text[end])) end--;
        }
        if (end > prefix.length) {
          write(text.slice(prefix.length, end));
          prefix = text.slice(0, end);
          historyImage = new Uint8Array(vm.memory.buffer).slice();
          firstHistoryBytes ??= historyImage.byteLength;
        }
      }
    }
    write(prefix ? text.slice(prefix.length) : text);
    vm.ghostty_render_state_update(term);
    new Uint8Array(vm.memory.buffer, output, count * cellSize).fill(0);
    const filled = vm.ghostty_render_state_get_viewport(term, output, count);
    if (filled < 0 || filled > count) throw Error("无效终端快照长度");
    const bytes = new DataView(vm.memory.buffer, output, filled * cellSize);
    const lines = [];
    for (let y = 0; y < rows; y++) {
      const spans = [];
      let previousASCII = false;
      for (let x = 0; x < columns; x++) {
        const index = y * columns + x;
        const offset = index * cellSize;
        const present = index < filled;
        const width = present ? bytes.getUint8(offset + 11) : 1;
        if (!width) continue; // continuation of a wide cell
        const code = present ? bytes.getUint32(offset, true) : 32;
        const clustered = present && bytes.getUint8(offset + 14) > 0;
        let text = String.fromCodePoint(code || 32);
        if (clustered) {
          const n = vm.ghostty_render_state_get_grapheme(
            term,
            y,
            x,
            glyph,
            256,
          );
          if (n <= 0 || n > 256) throw Error("无效终端字素长度");
          text = String.fromCodePoint(
            ...new Uint32Array(vm.memory.buffer, glyph, n),
          );
        }
        const fg = present ? color(bytes, offset + 4, 0xffffff) : "";
        const bg = present ? color(bytes, offset + 7, 0) : "";
        const flags = present ? bytes.getUint8(offset + 10) : 0;
        const bold = !!(flags & CellFlags.BOLD),
          inverse = !!(flags & CellFlags.INVERSE);
        const ascii = width === 1 && !clustered && code < 128;
        const prev = spans.at(-1);
        if (
          ascii &&
          previousASCII &&
          prev.fg === fg &&
          prev.bg === bg &&
          prev.bold === bold &&
          prev.inverse === inverse
        ) {
          prev.text += text;
          prev.width++;
        } else spans.push({ x, width, text, fg, bg, bold, inverse });
        previousASCII = ascii;
      }
      lines.push(spans);
    }
    return {
      columns,
      rows,
      lines,
      cursorX: vm.ghostty_render_state_get_cursor_x(term),
      cursorY: vm.ghostty_render_state_get_cursor_y(term),
    };
  }
  function dispose() {
    vm.ghostty_terminal_free(term);
    if (inputScratch)
      vm.ghostty_wasm_free_u8_array(inputScratch, inputCapacity);
    vm.ghostty_wasm_free_u8_array(glyph, 256 * 4);
    vm.ghostty_wasm_free_u8_array(output, count * cellSize);
    vm.ghostty_wasm_free_u8_array(configPtr, config.byteLength);
  }
  // memory.grow cannot be rewound. Complex captures can allocate past the
  // empty checkpoint. Bound that tail even for hostile or unusually large VT.
  const oversized = () =>
    baseline &&
    vm.memory.buffer.byteLength - (firstHistoryBytes ?? baseline.length) >
      16 << 20;
  return { columns, rows, render, dispose, oversized };
}

export function renderFrame(text, columns, rows) {
  const renderer = createRenderer(columns, rows);
  try {
    return renderer.render(text);
  } finally {
    renderer.dispose();
  }
}

const pool = new Map();
export function disposeTerminal(cacheKey) {
  pool.get(cacheKey)?.dispose();
  pool.delete(cacheKey);
}

export function renderFrameCached(cacheKey, text, columns, rows) {
  let entry = pool.get(cacheKey);
  if (entry && entry.columns === columns && entry.rows === rows) {
    pool.delete(cacheKey);
    pool.set(cacheKey, entry);
    if (typeof text === "string" && entry.text === text) return entry.frame;
  }
  if (
    !entry ||
    entry.columns !== columns ||
    entry.rows !== rows ||
    entry.oversized()
  ) {
    disposeTerminal(cacheKey);
    if (pool.size >= 16) disposeTerminal(pool.keys().next().value);
    entry = createRenderer(columns, rows, true);
    pool.set(cacheKey, entry);
  }
  try {
    entry.frame = entry.render(text);
    entry.text = text;
    return entry.frame;
  } catch (error) {
    // Do not call native destructors after a WASM trap. Dropping this last VM
    // reference also drops its entire linear memory, including native handles.
    pool.delete(cacheKey);
    if (error instanceof WebAssembly.RuntimeError)
      return renderFrame(text, columns, rows);
    throw error;
  }
}
