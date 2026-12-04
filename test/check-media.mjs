import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { projectItem } from "../host/codex.mjs";
import {
  MediaRegistry,
  extractLocalImagePaths,
  inspectImageBuffer,
} from "../host/media.mjs";
import {
  anchorTerminalImages,
  parseVtGraphics,
} from "../host/terminal-images.mjs";

// Valid 1x1 red PNG
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("projectItem extracts imageGeneration and imageView metadata without inlining base64 result", () => {
  const gen = projectItem({
    id: "exec-gen-1",
    type: "imageGeneration",
    status: "completed",
    revisedPrompt: "A crisp black and white T-Rex logo",
    result: PNG_1X1.toString("base64"),
    savedPath: "/tmp/exec-gen-1.png",
    transparentBackground: true,
    failure: null,
  });
  assert.equal(gen.type, "imageGeneration");
  assert.equal(gen.status, "completed");
  assert.equal(gen.text, "A crisp black and white T-Rex logo");
  assert.equal(gen.result, undefined);
  assert.equal(gen._media.length, 1);
  assert.equal(gen._media[0].path, "/tmp/exec-gen-1.png");
  assert.equal(gen._media[0].transparent, true);
  assert.equal(gen._media[0].codexItemId, "exec-gen-1");

  const view = projectItem({
    id: "exec-view-1",
    type: "imageView",
    path: "/tmp/screenshot.png",
  });
  assert.equal(view.type, "imageView");
  assert.equal(view.text, "screenshot.png");
  assert.equal(view._media[0].path, "/tmp/screenshot.png");
});

test("MediaRegistry validates magic bytes, enforces per-device scope, and supports SQLite fallback", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pf-media-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const imgPath = join(dir, "logo.png");
  const fakePath = join(dir, "fake.png");
  writeFileSync(imgPath, PNG_1X1);
  writeFileSync(fakePath, "not actually a png");

  // Create synthetic Codex thread_history_1.sqlite for fallback when savedPath is deleted
  const db = new DatabaseSync(join(dir, "thread_history_1.sqlite"));
  db.exec("create table thread_items(thread_id text, turn_id text, item_id text, item_json text)");
  db.prepare("insert into thread_items values(?,?,?,?)").run(
    "t-1",
    "turn-1",
    "item-fallback",
    JSON.stringify({
      type: "imageGeneration",
      id: "item-fallback",
      result: PNG_1X1.toString("base64"),
      transparentBackground: false,
    }),
  );
  db.close();

  const reg = new MediaRegistry({ cacheDir: join(dir, "cache"), codexRoot: dir });
  assert.equal(inspectImageBuffer(PNG_1X1).mime, "image/png");
  assert.equal(inspectImageBuffer(PNG_1X1).width, 1);
  assert.equal(reg.registerPath("dev-a", fakePath), null);

  const ref = reg.registerPath("dev-a", imgPath, { name: "logo.png" });
  assert.ok(ref?.id.startsWith("m_"));
  assert.equal(ref.width, 1);
  assert.equal(ref.height, 1);
  // Stable ID across repeated registrations
  assert.equal(reg.registerPath("dev-a", imgPath).id, ref.id);

  // Authorized device reads thumb & full
  const thumb = await reg.read("dev-a", ref.id, "thumb");
  assert.equal(thumb.mime, "image/png");
  assert.equal(Buffer.from(thumb.data, "base64").equals(PNG_1X1), true);
  const full = await reg.read("dev-a", ref.id, "full");
  assert.equal(Buffer.from(full.data, "base64").equals(PNG_1X1), true);

  // Different device is denied
  await assert.rejects(reg.read("dev-b", ref.id, "thumb"), /图片不可用或已过期/);
  await assert.rejects(reg.read("dev-a", "../etc/passwd", "thumb"), /图片标识无效/);

  // Deleted disk path falls back to Codex SQLite result
  const fbRef = reg.registerPath("dev-a", join(dir, "deleted.png"), {
    name: "deleted.png",
    codexFallback: { thread: "t-1", itemId: "item-fallback" },
  });
  assert.ok(fbRef?.id.startsWith("m_"));
  const fbFull = await reg.read("dev-a", fbRef.id, "full");
  assert.equal(Buffer.from(fbFull.data, "base64").equals(PNG_1X1), true);

  // Local image extraction confines to allowed roots
  const extracted = extractLocalImagePaths(
    `See [PNG](${imgPath}) and [fake](${fakePath}) and [web](https://example.com/a.png)`,
    dir,
  );
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].name, "logo.png");
});

test("parseVtGraphics decodes Kitty chunked APC and iTerm2 OSC 1337 images", () => {
  const b64 = PNG_1X1.toString("base64");
  const half = Math.floor(b64.length / 2);
  const vt =
    "Header\n" +
    `\x1b_Ga=T,f=100,i=7,c=12,r=6,m=1;${b64.slice(0, half)}\x1b\\` +
    `\x1b_Gi=7,m=0;${b64.slice(half)}\x1b\\` +
    "\n\x1b[10;3H" +
    `\x1b]1337;File=inline=1;name=${Buffer.from("chart.png").toString("base64")};width=16;height=8:${b64}\x07`;
  const parsed = parseVtGraphics(vt, 80, 24);
  assert.equal(parsed.length, 2);
  assert.deepEqual(
    { row: parsed[0].row, col: parsed[0].col, cols: parsed[0].cols, rows: parsed[0].rows },
    { row: 1, col: 0, cols: 12, rows: 6 },
  );
  assert.equal(parsed[0].buffer.equals(PNG_1X1), true);
  assert.deepEqual(
    {
      row: parsed[1].row,
      col: parsed[1].col,
      cols: parsed[1].cols,
      rows: parsed[1].rows,
      name: parsed[1].name,
    },
    { row: 9, col: 2, cols: 16, rows: 8, name: "chart.png" },
  );
});

test("anchorTerminalImages places images in Rex blank Kitty slots or inline below filename lines", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pf-anchor-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const imgA = join(dir, "exec-logo-a.png");
  const imgB = join(dir, "exec-logo-b.png");
  writeFileSync(imgA, PNG_1X1);
  writeFileSync(imgB, PNG_1X1);

  const reg = new MediaRegistry({ cacheDir: join(dir, "cache") });
  const refA = reg.registerPath("dev-a", imgA, { name: "exec-logo-a.png" });
  const refB = reg.registerPath("dev-a", imgB, { name: "exec-logo-b.png" });

  // Frame 1: blank 5-row Kitty slot right above filename mention -> mode="overlay"
  const line = (text) => [{ x: 0, width: text.length, text, fg: "", bg: "", bold: false, inverse: false }];
  const frameOverlay = {
    columns: 60,
    rows: 10,
    lines: [
      line("Generated logo:"),
      line(""),
      line(""),
      line(""),
      line(""),
      line(""),
      line("Saved exec-logo-a.png"),
      line("Ready"),
    ],
  };
  const turns = [{ id: "t1", items: [{ id: "i1", type: "imageGeneration", images: [refA, refB] }] }];
  const placed1 = anchorTerminalImages({
    frame: frameOverlay,
    turns,
    cwd: dir,
    deviceId: "dev-a",
    media: reg,
  });
  assert.equal(placed1.length, 1);
  assert.equal(placed1[0].mediaId, refA.id);
  assert.equal(placed1[0].mode, "overlay");
  assert.equal(placed1[0].row, 1);
  assert.equal(placed1[0].rows, 5);

  // Frame 2: no blank slot above filename -> mode="inline" anchored to matchRow
  const frameInline = {
    columns: 60,
    rows: 4,
    lines: [
      line("Done."),
      line(`File: ${imgB}`),
      line("Prompt >"),
    ],
  };
  const placed2 = anchorTerminalImages({
    frame: frameInline,
    turns,
    cwd: dir,
    deviceId: "dev-a",
    media: reg,
  });
  assert.equal(placed2.length, 1);
  assert.equal(placed2[0].mediaId, refB.id);
  assert.equal(placed2[0].mode, "inline");
  assert.equal(placed2[0].row, 1);
});
