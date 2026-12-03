import { stripVTControlCharacters } from "node:util";

const oneLine = (value) =>
  [
    ...stripVTControlCharacters(value.slice(0, 2048))
      .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
      .trim(),
  ]
    .slice(0, 80)
    .join("");
const chrome =
  /^(?:[^\p{L}\p{N}]*|(?:[$%#]|[\w.@:/~-]+(?:\s+[\w./~-]+){0,3}\s*[$%#])\s*|[›❯>]\s*|(?:press|esc to|tab to|shift\+tab|tip:|ask codex|openai codex|try ["']).*|.*(?:for shortcuts|context left|context \d+% used|weekly \d+% left).*|[─━─╭╰│└┌\- ]+)$/iu;

export function terminalPulse(text) {
  for (const raw of (text || "").split(/\r?\n/).reverse()) {
    const line = stripVTControlCharacters(raw)
      .trim()
      .replace(/^[│┃]\s*|\s*[│┃]$/gu, "")
      .trim();
    if (
      /^(?:[›❯>]\s*(?:ask codex|try ["'])|>_ OpenAI Codex\b|(?:[\w./:-]+\s+){0,3}[\w.-]+\s*·\s*[~/]|(?:~|\/)[\w./-]+$)/i.test(
        line,
      )
    )
      continue;
    if (line && !chrome.test(line)) return oneLine(line);
  }
}
export function chatPulse(chat) {
  if (chat?.preview?.text)
    return {
      preview: oneLine(chat.preview.text),
      item: chat.preview.id,
      size: chat.preview.text.length,
    };
  for (let t = (chat?.turns?.length ?? 0) - 1; t >= 0; t--) {
    const items = chat.turns[t].items;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (
        !/^(?:userMessage|agentMessage|localImage|历史索引 · (?:用户|Agent))$/.test(
          item.type,
        )
      )
        continue;
      const preview = oneLine(
        item.text || (item.type === "localImage" ? "[图片]" : ""),
      );
      if (preview) return { preview, item: item.id, size: item.text?.length };
    }
  }
}

export function nextPulse(previous, sample, at, now = Date.now()) {
  if (!sample?.preview) return undefined;
  const same =
    previous?.item === sample.item &&
    previous?.preview === sample.preview &&
    previous?.size === sample.size;
  const previousAt = previous?.updatedAt || 0;
  const updatedAt = same
    ? Math.max(previousAt, at || 0)
    : at > previousAt
    ? at
    : Math.max(now, previousAt + 1);
  return { ...sample, updatedAt };
}

// Catalog never waits for a terminal subprocess. Limit concurrent reads, and
// discard results if the pane's foreground identity changed during the read.
export class CatalogPulses {
  entries = new Map();
  reading = 0;
  queue = new Map();

  get(key, sample, now = Date.now()) {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { next: 0 };
      this.entries.set(key, entry);
    }
    if (entry.next <= now) {
      entry.next = Infinity;
      this.queue.set(key, async () => {
        try {
          const result = await sample(entry.value);
          entry.value = nextPulse(entry.value, result, result?.updatedAt);
        } catch {
          entry.value = undefined;
        } finally {
          entry.next = Date.now() + 6000;
        }
      });
      this.drain();
    }
    return entry.value;
  }

  drain() {
    if (this.reading >= 2 || !this.queue.size) return;
    const [key, task] = this.queue.entries().next().value;
    this.queue.delete(key);
    this.reading++;
    // Defer even the synchronous portion of a reader until after catalog serialization.
    setImmediate(() =>
      task().finally(() => {
        this.reading--;
        this.drain();
      }),
    );
  }
  retain(keys) {
    for (const key of this.entries.keys()) {
      if (keys.has(key)) continue;
      this.entries.delete(key);
      this.queue.delete(key);
    }
  }
}
