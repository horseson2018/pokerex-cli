import { hexHash } from "./security.mjs";

const hash = (value) => hexHash(JSON.stringify(value));
const footer =
  /^(?:(?:press )?(?:enter|esc(?:ape)?|tab|↑|↓|arrow keys)\b.*(?:confirm|select|submit|cancel|navigate|exit)|[↑↓↵⏎].*(?:select|navigate|confirm))/i;
const option = /^([›❯>▶●])?\s*(?:([1-9])\s*[.)]\s*)?(.+)$/u;

function menuOption(line) {
  const [, marker, digit, label] = option.exec(line) ?? [];
  if (!label) return null;
  const shortcut = /\(([a-z0-9]|esc(?:ape)?|enter)\)$/i
    .exec(label)?.[1]
    .toLowerCase();
  const approval = /^(yes|no|allow|deny|approve|reject|cancel)\b/i
    .exec(label)?.[1]
    .toLowerCase();
  if (!digit && !approval) return null;
  if (
    !digit &&
    !shortcut &&
    !/^(?:yes|no|allow|deny|approve|reject|cancel)$/i.test(label)
  )
    return null;
  let key = shortcut ?? digit;
  if (key === "esc") key = "escape";
  if (!key) key = { yes: "y", no: "n", cancel: "escape" }[approval];
  return { label, key, ...(marker && { primary: true }) };
}

export function parseScreenPrompt(frame, frameID) {
  if (!frameID || !Array.isArray(frame?.lines)) return null;
  const lines = [];
  for (const row of frame.lines.slice(-18)) {
    const text =
      typeof row === "string" ? row : row.map((span) => span.text).join("");
    const interior = text.replace(/^\s*[│┃]|[│┃]\s*$/gu, "");
    const line = interior.trim();
    if (!line || /^[\s─━╭╮╯╰┌┐└┘│]+$/u.test(line)) continue;
    const previous = lines.at(-1);
    if (
      /^\s{4}/u.test(interior) &&
      previous &&
      menuOption(previous) &&
      !menuOption(line) &&
      !footer.test(line)
    )
      lines[lines.length - 1] += " " + line;
    else lines.push(line);
  }

  while (lines.length && footer.test(lines.at(-1))) lines.pop();
  if (!lines.length) return null;
  const yesNo =
    /(?:\(\s*y\s*\/\s*n\s*\)|\[\s*y\s*\/\s*n\s*\])\s*[:?]?$/i.test(lines.at(-1));
  let options = [];
  if (yesNo) {
    options = [
      { label: "Yes", key: "y" },
      { label: "No", key: "n" },
    ];
  } else {
    while (lines.length) {
      const parsed = menuOption(lines.at(-1));
      if (!parsed) break;
      options.unshift(parsed);
      lines.pop();
    }
    if (options.length < 2) return null;
    const selected = options.findIndex((item) => item.primary);
    const question = /[?？]|\b(?:select|choose|confirm|approval)\b/i.test(
      lines.slice(-5).join(" "),
    );
    const choices = options.every(({ label }) =>
      /^(?:yes|no|allow|approve|deny|reject|cancel)(?:$|[, (])/i.test(label),
    );
    const simple = options.every(({ label }) =>
      /^(?:yes|no|allow|approve|deny|reject|cancel)$/i.test(label),
    );
    if (
      !(choices && (simple || selected >= 0 || question)) &&
      !(selected >= 0 && question)
    )
      return null;
    // Arrow-only menus have no letter shortcut. Use the visible selection as
    // the origin, then submit once; never guess a hotkey from the label.
    for (const [index, item] of options.entries()) {
      if (item.key) continue;
      if (selected < 0) return null;
      const distance = index - selected;
      item.key = distance === 0 ? "enter" : distance < 0 ? "up" : "down";
      if (distance)
        item.text =
          (distance < 0 ? "\x1b[A" : "\x1b[B").repeat(Math.abs(distance)) +
          "\r";
    }
    if (
      new Set(options.map((item) => item.text ?? item.key)).size !==
      options.length
    )
      return null;
  }
  const summary = lines.slice(-4).join("\n").slice(-600);
  return {
    id: hash([frameID, options]),
    title: "等待终端确认",
    summary,
    frameID,
    options,
    ...(yesNo && { kind: "yesNo" }),
  };
}

// A subscription lives for one RPC. Register before the first read so an
// event racing an async snapshot cannot get lost. No device shares payloads.
export class PaneHub {
  constructor(rex) {
    this.subscriptions = new Map();
    this.watcher = rex?.watchEvents((event) => {
      const block = event.block_id ?? event.data?.block_id;
      if (block) return this.notify(block);
      const session = event.session_id ?? event.data?.session_id;
      for (const group of this.subscriptions.values()) {
        for (const sub of group) {
          if (
            session === sub.session ||
            (!session && /^server_/.test(event.type))
          )
            sub.notify();
        }
      }
    });
  }
  notify(blockId) {
    for (const sub of this.subscriptions.get(blockId) ?? []) sub.notify();
  }
  stop() {
    this.watcher?.stop();
    this.stopped = true;
    for (const block of this.subscriptions.keys()) this.notify(block);
  }
  // Readers receive (args, deviceId). getChat returns a detail payload,
  // getScreen a raw Rex frame or screen RPC payload, getStatus binding metadata.
  async sync({ deviceId, args, getChat, getScreen, getStatus }) {
    const { block, session } = args;
    const deadline =
      performance.now() +
      Math.max(0, Math.min(Number(args.waitMs ?? 3000) || 0, 5000));
    const group = this.subscriptions.get(block) ?? new Set();
    this.subscriptions.set(block, group);
    let dirty, wake;
    const sub = {
      session,
      notify() {
        dirty = true;
        wake?.();
      },
    };
    group.add(sub);
    try {
      for (;;) {
        dirty = false;
        const status = (await getStatus?.(args, deviceId)) ?? {};
        const [chat, frame] = await Promise.all([
          getChat(args, deviceId),
          getScreen(args, deviceId),
        ]);
        const binding = {};
        for (const field of ["stamp", "run", "thread"]) {
          const values = [status?.[field], chat?.[field], frame[field]].filter(
            (v) => v != null,
          );
          if (new Set(values).size > 1)
            throw Object.assign(Error("窗格运行已变更，请重新同步"), {
              definite: true,
            });
          const value = values[0] ?? args[field];
          if (value !== undefined) binding[field] = value;
        }
        const capabilities = {};
        for (const field of ["mode", "actions", "ptyWritable"]) {
          const value = status?.[field] ?? chat?.[field];
          if (value !== undefined) capabilities[field] = value;
        }
        // Match the legacy screen RPC fingerprint, which precedes binding fields
        // and terminal image overlay metadata.
        const { frameID, stamp, run, thread, images, ...raw } = frame;
        const rawFrameID = frameID || hash(raw);
        const screenHash = images?.length
          ? hash([rawFrameID, images])
          : rawFrameID;
        const chatVersion = hash([chat, status, binding]);
        const versions = { chatVersion, screenHash, ...binding };
        const chatChanged = chatVersion !== args.chatVersion;
        const screenChanged = screenHash !== args.screenHash;
        if (chatChanged || screenChanged)
          return {
            unchanged: false,
            ...versions,
            ...capabilities,
            ...(chatChanged && { chat }),
            ...(screenChanged && {
              screen: { ...frame, frameID: rawFrameID },
              screenPrompt: parseScreenPrompt(frame, rawFrameID),
            }),
          };
        const remaining = deadline - performance.now();
        if (this.stopped || remaining <= 0)
          return { unchanged: true, ...versions };
        if (dirty) continue;
        // Refresh once at the deadline as Rex need not publish a PTY event for
        // every byte, and history files can change independently of Rex.
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, remaining);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wake = undefined;
      }
    } finally {
      group.delete(sub);
      if (!group.size) this.subscriptions.delete(block);
    }
  }
}
