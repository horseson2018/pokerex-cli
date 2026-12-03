import { readFileSync, unlinkSync } from "node:fs";
import { spawn } from "node:child_process";
const [file, isolatedHome, codex] = process.argv.slice(2);
const { address, token, cwd } = JSON.parse(readFileSync(file, "utf8"));
unlinkSync(file);
const env = { ...process.env, PANEFERRY_TUI_TICKET: token };
if (isolatedHome) env.CODEX_HOME = isolatedHome;
const child = spawn(
  codex ?? "codex",
  [
    "--remote",
    address,
    "--remote-auth-token-env",
    "PANEFERRY_TUI_TICKET",
    "-C",
    cwd,
  ],
  { stdio: "inherit", env },
);
for (const sig of ["SIGTERM", "SIGHUP"]) process.on(sig, () => child.kill(sig));
child.on("exit", (code) => process.exit(code ?? 1));
