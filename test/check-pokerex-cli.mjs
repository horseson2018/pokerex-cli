import assert from "node:assert/strict";
import test from "node:test";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeQR, renderTerminalQR } from "../cli/qr.mjs";
import {
  COMPANION_ROOT,
  ensureConfig,
  launchAgentPlist,
} from "../cli/runtime.mjs";

const CLI = join(COMPANION_ROOT, "bin", "pokerex.mjs");
const ADMIN = join(COMPANION_ROOT, "host", "admin.mjs");
const han = /\p{Script=Han}/u;
const run = promisify(execFile);

test("CLI and admin sources contain no Han characters", () => {
  const cliDir = join(COMPANION_ROOT, "cli");
  const sources = [
    CLI,
    ADMIN,
    ...readdirSync(cliDir)
      .filter((file) => file.endsWith(".mjs"))
      .map((file) => join(cliDir, file)),
  ];
  for (const file of sources) assert.doesNotMatch(readFileSync(file, "utf8"), han, file);
});

test("QR encoder builds valid finder patterns and renders half-block terminal output for pairing payloads", () => {
  const payload = JSON.stringify({
    mac: "00000000-0000-4000-8000-000000000001",
    url: "https://192.0.2.10:48443",
    pin: "a".repeat(64),
    token: "b".repeat(32),
    expires: Date.now() + 300000,
    remote: "",
  });
  const matrix = encodeQR(payload);
  const n = matrix.length;
  assert.ok(n >= 21 && (n - 17) % 4 === 0);
  // Check top-left, top-right, bottom-left 7x7 finder outer borders
  for (const [sr, sc] of [
    [0, 0],
    [0, n - 7],
    [n - 7, 0],
  ]) {
    for (let i = 0; i < 7; i++) {
      assert.equal(matrix[sr][sc + i], 1);
      assert.equal(matrix[sr + 6][sc + i], 1);
      assert.equal(matrix[sr + i][sc], 1);
      assert.equal(matrix[sr + i][sc + 6], 1);
    }
    assert.equal(matrix[sr + 3][sc + 3], 1);
  }
  const rendered = renderTerminalQR(payload);
  assert.ok(rendered.includes("▀") || rendered.includes("▄") || rendered.includes("█"));
  assert.equal(rendered.split("\n").length, Math.ceil((n + 4) / 2));
});

test("CLI --help, --version, projects and launchAgent plist work cleanly", () => {
  const help = execFileSync(process.execPath, [CLI, "--help"], {
    encoding: "utf8",
  });
  assert.doesNotMatch(help, han);
  assert.match(help, /Pokerex CLI/);
  assert.match(help, /Usage:/);
  assert.match(help, /pokerex pair/);
  assert.match(help, /pokerex service/);

  const ver = execFileSync(process.execPath, [CLI, "--version"], {
    encoding: "utf8",
  }).trim();
  assert.match(ver, /^pokerex \d+\.\d+\.\d+/);

  const dir = mkdtempSync(join(tmpdir(), "pokerex-cli-test-"));
  try {
    const cfg = ensureConfig({ rex: "unix:///tmp/test-rex.sock" }, dir);
    assert.equal(cfg.port, 48443);
    assert.ok(cfg.projects.length >= 1);

    const plist = launchAgentPlist(dir);
    assert.match(plist, /app\.paneferry\.pokerex/);
    assert.match(plist, /<string>start<\/string>/);
    assert.match(plist, /<string>--foreground<\/string>/);

    const status = execFileSync(process.execPath, [CLI, "status", "--json"], {
      encoding: "utf8",
      env: { ...process.env, POKEREX_STATE: dir },
    });
    assert.equal(JSON.parse(status).running, false);
    const env = { ...process.env, POKEREX_STATE: dir, LC_ALL: "zh_CN.UTF-8" };
    for (const [entry, args, expected, code] of [
      [CLI, ["status"], /companion service stopped/, 0],
      [CLI, ["projects"], /Allowed project directories/, 0],
      [CLI, ["logs"], /No log file yet/, 0],
      [CLI, ["doctor"], /Companion service.*Stopped\. Run pokerex start/, 1],
      [CLI, ["pair", "allow"], /companion service is stopped/, 1],
      [CLI, ["typo"], /Unknown command: typo.*pokerex --help/, 1],
      [ADMIN, ["status"], /companion service is stopped/, 1],
    ]) {
      const result = spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", env });
      assert.equal(result.status, code);
      const output = result.stdout + result.stderr;
      assert.match(output, expected);
      assert.doesNotMatch(output, han);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("running status, pairing and admin errors use English with a Chinese system locale", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pokerex-cli-admin-"));
  const env = { ...process.env, POKEREX_STATE: dir, LC_ALL: "zh_CN.UTF-8" };
  const status = {
    name: "Office Mac",
    url: "https://127.0.0.1:48443",
    pending: [{ handle: "pair-request", name: "Test iPhone", code: "123456" }],
    devices: [{ id: "test-id", name: "Paired iPhone" }],
    invite: { expires: Date.now() + 300000 },
  };
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const command = JSON.parse(Buffer.concat(chunks));
    requests.push(command);
    response.setHeader("content-type", "application/json");
    if (command.action === "remote") {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: "请配置完整中继参数" }));
    } else {
      response.end(JSON.stringify(status));
    }
  });
  try {
    server.listen(join(dir, "admin.sock"));
    await once(server, "listening");
    for (const [args, expected] of [
      [["status"], /Pending pairing requests.*Verification code: 123456/s],
      [["pair", "--no-qr"], /Pair your iPhone.*Nearby Macs.*Invitation expires at/s],
      [["pair", "allow"], /Pairing approved for Test iPhone/],
      [["pair", "deny"], /Pairing denied for Test iPhone/],
      [["devices"], /Paired devices.*Paired iPhone/s],
      [["remote", "status"], /Remote relay: disabled/],
    ]) {
      const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { env });
      assert.match(stdout, expected);
      assert.doesNotMatch(stdout + stderr, han);
    }
    for (const entry of [CLI, ADMIN]) {
      await assert.rejects(
        run(process.execPath, [entry, "remote", "on"], { env }),
        (error) => {
          assert.match(error.stderr, /Check the relay configuration and certificate path/);
          assert.doesNotMatch(error.stdout + error.stderr, han);
          return error.code === 1;
        },
      );
    }
    assert.ok(requests.some(({ action, value }) => action === "allow" && value === "pair-request"));
    assert.ok(requests.some(({ action, value }) => action === "deny" && value === "pair-request"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
