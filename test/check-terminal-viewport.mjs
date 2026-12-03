import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Rex } from "../host/rex.mjs";
import { TerminalViewports } from "../host/viewport.mjs";

async function until(check) {
  for (let i = 0; i < 120; i++) {
    const result = await check();
    if (result) return result;
    await delay(40);
  }
  assert.fail("timed out waiting for the private Rex terminal");
}

test("real PTY resizes, honors competing clients, and restores the desktop size", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pf-viewport-"));
  const server = "unix://" + join(dir, "rex.sock");
  await mkdir(join(dir, "state"));
  await writeFile(join(dir, "init.lua"), "");
  const process = spawn(
    "rex",
    [
      "server",
      "run",
      "--listen",
      server,
      "--state-dir",
      join(dir, "state"),
      "--config",
      join(dir, "init.lua"),
      "--restore=false",
      "--no-fs",
    ],
    { stdio: "ignore" },
  );
  const closed = once(process, "close");
  const rex = new Rex(server);
  const phone = new TerminalViewports(server, 1600);
  const desktop = new TerminalViewports(server);
  t.after(async () => {
    phone.clear("phone");
    desktop.clear("Mac");
    process.kill();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });
  await until(() =>
    rex.json("api", "call", "server.status", "{}").catch(() => false),
  );
  // The child prints the kernel's PTY dimensions on every SIGWINCH.
  const program =
    'import os,signal,time\ndef show(*_):\n c,r=os.get_terminal_size();print(f"PTY={c}x{r}",flush=True)\nsignal.signal(signal.SIGWINCH,show);show()\nwhile True: signal.pause()';
  const made = await rex.json(
    "new",
    "PF viewport test",
    "-c",
    dir,
    "--json",
    "--shell",
    "none",
    "--",
    "/usr/bin/python3",
    "-u",
    "-c",
    program,
  );
  const target = {
    session: made.session_id,
    block: made.initial_windows[0].block_ids[0],
  };
  const size = () => rex.call(target, "size");
  const initial = await size();
  async function expect(columns, rows) {
    return until(async () => {
      const s = await size();
      if (s.columns !== columns || s.rows !== rows) return false;
      return (
        (await rex.capture(target, 12)).includes(
          "PTY=" + columns + "x" + rows,
        ) && s
      );
    });
  }
  await expect(initial.columns, initial.rows);
  const set = (mgr, id, seq, columns, rows, take = false) =>
    mgr.update(id, target, seq, columns ? { columns, rows, take } : null);
  set(desktop, "Mac", 1, 155, 55);
  const mac = await expect(155, 55);
  // Entering Auto mode takes the phone viewport without a tap.
  set(phone, "phone", 1, 53, 49, true);
  const mobile = await expect(53, 49);
  assert.notEqual(mobile.owner, mac.owner);
  set(phone, "phone", 2, 53, 28);
  assert.equal((await expect(53, 28)).owner, mobile.owner);
  set(phone, "phone", 1); // delayed release from the previous layout
  assert.equal((await size()).owner, mobile.owner);
  set(phone, "phone", 3);
  assert.equal((await expect(155, 55)).owner, mac.owner);
  set(phone, "phone", 2, 53, 28); // late sync after leaving
  assert.equal((await size()).owner, mac.owner);
  // A new phone viewing the terminal can take it, then lose it to the Mac.
  set(phone, "phone", 4, 53, 49, true);
  await expect(53, 49);
  desktop.clear("Mac");
  set(desktop, "Mac", 5, 160, 48);
  const active = await expect(160, 48);
  set(phone, "phone", 4, 53, 49, true); // paneSync renews a claim without replaying it
  assert.equal((await size()).owner, active.owner);
  set(phone, "phone", 5, 90, 22);
  await until(async () =>
    (await size()).desired.some((d) => d.columns === 90 && d.rows === 22),
  );
  assert.equal((await size()).owner, active.owner);
  // A deliberate phone input reclaims the viewport on the existing connection.
  set(phone, "phone", 6, 90, 22, true);
  const reclaimed = await expect(90, 22);
  assert.notEqual(reclaimed.owner, active.owner);
  // A lost connection ages out even with no explicit release.
  await until(async () => (await size()).desired.length === 1);
  assert.equal((await size()).owner, active.owner);
  assert.throws(() => set(phone, "phone", 6, 20000, 9), /无效/);
});
