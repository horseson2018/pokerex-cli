import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

// A real PTY program asks Rex for its cursor position after each colored marker.
// The RPC under test replays Rex's VT independently. Neither side supplies the other's widths.
export async function checkTerminalWidth({ work, rex, screen }) {
  const samples = [
    "ASCII",
    "中文",
    "🙂",
    "e\u0301",
    "中🙂e\u0301",
    "👩🏽‍💻",
    "🇨🇳",
    "❤️",
    "⚙︎",
    "🫠",
    "かな한",
    "QA-VT 中文🙂",
  ];
  writeFileSync(join(work, "width-samples.json"), JSON.stringify(samples));
  const program = join(work, "width-check.py");
  writeFileSync(
    program,
    String.raw`import json, os, select, time, tty
tty.setraw(0)
def write(text): os.write(1, text.encode())
write('\x1b[?1049h\x1b[2J')
reports = []
for row, text in enumerate(json.load(open('width-samples.json')), 1):
    write(f'\x1b[{row};1H\x1b[32m{text}\x1b[31m|\x1b[0m\x1b[6n')
    reply = b''
    while not reply.endswith(b'R') and select.select([0], [], [], 2)[0]:
        reply += os.read(0, 64)
    reports.append(reply.decode())
with open('width-replies.tmp', 'w') as f: json.dump(reports, f)
os.replace('width-replies.tmp', 'width-replies.json')
while True: time.sleep(1)
`,
  );
  const made = JSON.parse(
    await rex(
      "new",
      "PF Unicode columns",
      "-c",
      work,
      "--shell",
      "none",
      "--json",
      "--",
      "/usr/bin/python3",
      program,
    ),
  );
  try {
    const resultFile = join(work, "width-replies.json");
    for (let i = 0; i < 100 && !existsSync(resultFile); i++) await pause(80);
    const reports = JSON.parse(readFileSync(resultFile));
    const grid = await screen({
      session: made.session_id,
      block: made.initial_windows[0].block_ids[0],
    });
    const columns = [];
    for (const [y, sample] of samples.entries()) {
      const match = /^\x1b\[(\d+);(\d+)R$/.exec(reports[y]);
      assert(match && Number(match[1]) === y + 1);
      const red = grid.lines[y].find(
        (span) => span.fg === "1" && span.text === "|",
      );
      assert(red, "Missing colored marker: " + sample);
      const green = grid.lines[y].filter((span) => span.fg === "2");
      assert.equal(green.map((span) => span.text).join(""), sample);
      assert.equal(red.x, Number(match[2]) - 2, sample);
      assert.equal(
        green.reduce((total, s) => total + s.width, 0),
        red.x,
        sample,
      );
      columns.push(red.x);
    }
    assert.equal(grid.cursorX, columns.at(-1) + 1);
    assert.equal(grid.cursorY, samples.length - 1);
    return {
      samples: samples.length,
      markerColumns: columns,
      cursor: [grid.cursorX, grid.cursorY],
    };
  } finally {
    await rex("kill", made.session_id);
  }
}
