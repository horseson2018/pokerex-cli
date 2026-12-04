import { accessSync, constants } from "node:fs";
import { join as pathJoin } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { renderFrameCached } from "./vt.mjs";
import { parseVtGraphics } from "./terminal-images.mjs";
import { fileURLToPath } from "node:url";

// A process sample can only be inspected through the Rex socket and pane
// that produced it. Keep this provenance out of the serializable Rex result.
const foregroundReaders = new WeakMap();
const frameGraphics = new WeakMap();
export function graphicsForFrame(frame) {
  return frameGraphics.get(frame) ?? [];
}

export function execute(
  bin,
  args,
  { input, limit = 20 << 20, timeout = 10000 } = {},
) {
  return new Promise((resolve, reject) => {
    const cp = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out = [],
      err = [];
    let size = 0;
    const timer = setTimeout(() => cp.kill("SIGKILL"), timeout);
    cp.stdout.on("data", (b) => {
      size += b.length;
      if (size > limit) cp.kill();
      else out.push(b);
    });
    cp.stderr.on("data", (b) => {
      if (err.length < 8) err.push(b);
    });
    cp.stdin.on("error", () => {});
    cp.stdin.end(input);
    cp.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    cp.on("close", (c) => {
      clearTimeout(timer);
      if (c !== 0 || size > limit)
        reject(
          Error(
            Buffer.concat(err).toString().trim().slice(0, 300) ||
              "本机服务未返回",
          ),
        );
      else resolve(Buffer.concat(out).toString());
    });
  });
}
// Resolve the panel title shown in Mac Rex: preserve explicit user labels,
// otherwise prefer the live terminal title (cleaning user@host:path prompts),
// foreground non-shell process name, or working-directory basename.
export function resolvePaneName({ label, title, foreground, project } = {}) {
  const cleanLabel = typeof label === "string" ? label.trim() : "";
  if (cleanLabel && !/^shell$/i.test(cleanLabel)) return cleanLabel;
  const cleanTitle =
    typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "";
  if (cleanTitle && !/^shell$/i.test(cleanTitle)) {
    const hostPath = /^[^@\s]+@[^:\s]+:(.+)$/.exec(cleanTitle);
    if (hostPath) {
      const trimmed = hostPath[1].trim().replace(/\/+$/, "");
      if (trimmed === "~" || trimmed === "") return "~";
      const seg = trimmed.split("/").filter(Boolean).at(-1);
      if (seg) return seg;
    }
    return cleanTitle;
  }
  const fg = typeof foreground === "string" ? foreground.trim() : "";
  if (fg && !/^(?:zsh|bash|sh|fish|tcsh|csh|ksh|dash|login)$/i.test(fg))
    return fg;
  const dir = typeof project === "string" ? project.trim() : "";
  if (dir) return dir;
  return fg || cleanLabel || "shell";
}

// Resolve the tab title shown in Mac Rex: keep explicit custom window labels,
// and replace auto-generated "Window <hex>" placeholders with the focused
// panel's name (falling back to the first panel in that window).
export function resolveTabName(label, windowBlocks = []) {
  const clean = typeof label === "string" ? label.trim() : "";
  if (clean && !/^Window [0-9a-f]{6,}$/i.test(clean)) return clean;
  const active =
    windowBlocks.find((b) => b.focused && b.name) ??
    windowBlocks.find((b) => b.name);
  return active?.name || clean || "标签页";
}

// Bound background discovery so a large workspace cannot exhaust processes or
// starve the separate hot path for foreground input and terminal frames.
export async function mapDiscovery(rows, fn) {
  const output = new Array(rows.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(rows.length, 4) }, async () => {
      while (next < rows.length) {
        const i = next++;
        output[i] = await fn(rows[i]);
      }
    }),
  );
  return output;
}
export class Rex {
  constructor(server) {
    if (!server) throw Error("必须指定本机 Rex socket");
    if (!server.startsWith("unix:///"))
      throw Error("只支持本机 Rex Unix socket");
    this.server = server;
    this.codex = (process.env.PATH ?? "")
      .split(":")
      .map((p) => pathJoin(p, "codex"))
      .find((p) => {
        try {
          accessSync(p, constants.X_OK);
          return true;
        } catch {
          return false;
        }
      });
  }
  raw(...args) {
    return execute("rex", ["--autostart=false", "-S", this.server, ...args]);
  }
  async json(...args) {
    return JSON.parse(await this.raw(...args));
  }
  async create(name, cwd, run) {
    const args = ["new", name, "-c", cwd, "--json"];
    if (run)
      args.push(
        "--shell",
        "none",
        "--",
        process.execPath,
        fileURLToPath(new URL("./tui-launch.mjs", import.meta.url)),
        run.ticket,
        process.env.CODEX_HOME ?? "",
        this.codex ?? "codex",
      );
    const r = await this.json(...args);
    return {
      session: r.session_id,
      window: r.initial_windows[0].window_id,
      block: r.initial_windows[0].block_ids[0],
    };
  }
  static foregroundScreenReader(front) {
    return foregroundReaders.get(front);
  }
  async call(t, method, args = {}) {
    const result = await this.json(
      "block",
      "call",
      "-s",
      t.session,
      "-b",
      t.block,
      method,
      JSON.stringify(args),
    );
    if (method === "process" && result?.foreground) {
      const target = { session: t.session, block: t.block };
      foregroundReaders.set(result.foreground, async () => {
        const frame = await this.screen(target);
        return frame.lines
          .map((line) => line.map((span) => span.text).join(""))
          .join("\n");
      });
    }
    return result;
  }
  async list() {
    const raw = await this.json("ls", "--json");
    const rows = Array.isArray(raw) ? raw : (raw.sessions ?? []);
    return (
      await mapDiscovery(rows, async (row) => {
        try {
          const s = await this.json(
            "session",
            "inspect",
            row.session_id,
            "--json",
          );
          const blocks = (s.windows ?? []).flatMap((w) =>
            (w.layers ?? []).flatMap((layer) =>
              (layer.blocks ?? [])
                .filter((b) => b.creator_name === "com.superlogical.terminal")
                .map((b) => ({
                  id: b.block_id,
                  name: b.label,
                  window: w.window_id,
                  tab: w.label,
                  focused: b.block_id === w.focused_block_id,
                  host: b.host_id,
                })),
            ),
          );
          return { id: s.session_id, name: s.label, blocks };
        } catch {
          return null;
        }
      })
    ).filter(Boolean);
  }
  async screen(t) {
    const [size, modes, frame] = await Promise.all([
      this.call(t, "size"),
      this.call(t, "modes"),
      this.call(t, "format", {
        format: "vt",
        extra_cursor: true,
        extra_modes: true,
        extra_style: true,
        extra_palette: true,
        max_bytes: 64000,
      }),
    ]);
    let vt = frame.content,
      offset = Buffer.byteLength(vt);
    while (frame.id != null && offset < frame.total) {
      if (frame.total > 16 << 20) throw Error("终端历史过大");
      const r = await this.call(t, "blob_read", {
        id: frame.id,
        offset,
        max_bytes: 64000,
      });
      if (!r.data) throw Error("终端快照分块不完整");
      vt += r.data;
      offset += Buffer.byteLength(r.data);
    }
    const modeList = Array.isArray(modes?.modes) ? modes.modes : [];
    const altScreen =
      modes?.screen === "alternate" ||
      modeList.some(
        (m) =>
          m.set === true &&
          (m.name === "alt_screen" ||
            m.name === "alt_screen_legacy" ||
            m.name === "alt_screen_save_cursor_clear_enter"),
      );
    const rendered = {
      ...structuredClone(
        renderFrameCached(t.block, vt, size.columns, size.rows),
      ),
      cursorVisible:
        modeList.find((m) => m.name === "cursor_visible")?.set !== false,
      ...(altScreen ? { altScreen: true } : {}),
    };
    const graphics = parseVtGraphics(vt, size.columns, size.rows);
    if (graphics.length) frameGraphics.set(rendered, graphics);
    return rendered;
  }
  async previewTail(t) {
    const limit = 8192;
    const frame = await this.call(t, "format", {
      format: "text",
      max_bytes: limit,
    });
    const head = frame.content ?? "";
    if (
      frame.eof === true ||
      (frame.total != null && Buffer.byteLength(head) === frame.total)
    )
      return head;
    if (
      frame.id == null ||
      !Number.isSafeInteger(frame.total) ||
      frame.total < 1
    )
      return "";
    const offset = Math.max(0, frame.total - 2048);
    const tail = await this.call(t, "blob_read", {
      // Rex counts JSON escaping toward max_bytes. Reserve room for 2 KiB
      // of data even when every byte needs a six-character escape.
      id: frame.id,
      offset,
      max_bytes: 16384,
    });
    if (
      !tail.data ||
      (tail.eof !== true &&
        offset + Buffer.byteLength(tail.data) !== frame.total)
    )
      return "";
    if (offset === 0) return tail.data;
    // A byte offset can bisect a wrapped line or UTF-8 code point.
    const newline = tail.data.indexOf("\n");
    return newline < 0 ? "" : tail.data.slice(newline + 1);
  }
  async capture(t, lines = 120) {
    if (!Number.isSafeInteger(lines) || lines < 1) return "";
    const text = await this.raw(
      "capture",
      "-s",
      t.session,
      "-b",
      t.block,
      "--trim",
    );
    return text
      .replace(/\r?\n$/, "")
      .split(/\r?\n/)
      .slice(-lines)
      .join("\n");
  }
  async pasteForSubmit(t, text) {
    const input = /[\r\n]/.test(text) ? "\x1b[200~" + text + "\x1b[201~" : text;
    await execute(
      "rex",
      [
        "--autostart=false",
        "-S",
        this.server,
        "send",
        "-s",
        t.session,
        "-b",
        t.block,
      ],
      { input },
    );
    await delay(180);
  }
  async sendBracketed(t, text) {
    await this.pasteForSubmit(t, text);
    return this.input(t, { key: "enter" });
  }
  watchEvents(onEvent) {
    let child,
      retry,
      stopped = false,
      backoff = 250;
    const connect = () => {
      child = spawn(
        "rex",
        ["--autostart=false", "-S", this.server, "events", "--json", "--all"],
        {
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      const lines = createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
      });
      lines.on("line", (line) => {
        if (stopped) return;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (!event || typeof event !== "object" || Array.isArray(event)) return;
        backoff = 250;
        onEvent(event);
      });
      // Even spawn errors are followed by close. Schedule exactly one retry.
      child.on("error", () => {});
      child.once("close", () => {
        lines.close();
        child = null;
        if (stopped) return;
        retry = setTimeout(connect, backoff);
        backoff = Math.min(backoff * 2, 8000);
      });
    };
    connect();
    return {
      stop() {
        stopped = true;
        clearTimeout(retry);
        child?.kill();
      },
    };
  }
  async input(t, { key, text }) {
    if (key) {
      if (
        !/^(enter|escape|tab|backspace|up|down|left|right|ctrl\+[a-z])$/.test(
          key,
        )
      )
        throw Error("不支持的按键");
      return this.raw("send-key", "-s", t.session, "-b", t.block, key);
    }
    if (typeof text !== "string" || !text.length || text.length > 8192)
      throw Error("无效终端输入");
    return execute(
      "rex",
      [
        "--autostart=false",
        "-S",
        this.server,
        "send",
        "-s",
        t.session,
        "-b",
        t.block,
      ],
      { input: text },
    );
  }
}
