import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, appendFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Store } from "../host/store.mjs";

if (process.argv[2] === "--child") {
  const [dir, op] = process.argv.slice(3),
    store = new Store(join(dir, "receipt.sqlite"));
  await store.once("test-device", op, { kind: "write" }, async () => {
    appendFileSync(join(dir, "count"), "x");
    process.exit(47); // Action took effect before the completion row was written.
  });
} else {
  const dir = mkdtempSync(join(tmpdir(), "pf-receipt-"));
  try {
    const op = randomUUID();
    const child = spawnSync(process.execPath, [
      fileURLToPath(import.meta.url),
      "--child",
      dir,
      op,
    ]);
    assert.equal(child.status, 47);
    const reopened = new Store(join(dir, "receipt.sqlite"));
    const receipt = await reopened.once(
      "test-device",
      op,
      { kind: "write" },
      () => appendFileSync(join(dir, "count"), "x"),
    );
    assert.equal(receipt.status, "unknown");
    assert.equal(readFileSync(join(dir, "count"), "utf8"), "x");
    assert.throws(() =>
      reopened.replay("test-device", op, { kind: "different" }),
    );
    reopened.db.close();
    console.log(
      "receipt journal crash: unknown, side effect count 1, conflicting opID rejected",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
