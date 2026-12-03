// Opt-in interactive observer. Never prints a decision or modifies displayed text.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, appendFileSync, statSync } from "node:fs";
import { claudeRegistration, observerFile } from "../host/manual-agents.mjs";
import { uuid } from "../host/agent-history.mjs";
async function observe() {
  let data = "";
  for await (const c of process.stdin) {
    data += c;
    if (data.length > 2 ** 20) return;
  }
  const e = JSON.parse(data);
  if (!uuid(e.session_id)) return;
  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const dir =
    process.env.PANEFERRY_STATE ||
    join(homedir(), "Library", "Application Support", "PaneFerry");
  let pid = process.ppid;
  for (let i = 0; i < 8 && pid > 1; i++) {
    const reg = await claudeRegistration(root, pid);
    if (reg?.sessionId === e.session_id && reg.cwd === e.cwd) {
      let row;
      switch (e.hook_event_name) {
        case "SessionStart":
          row = { type: "start" };
          break;
        case "UserPromptSubmit":
          row = {
            type: "prompt",
            offset:
              statSync(e.transcript_path, { throwIfNoEntry: false })?.size ?? 0,
          };
          break;
        case "Stop":
          row = { type: "stop" };
          break;
        case "SessionEnd":
          row = { type: "end" };
          break;
        case "MessageDisplay":
          if (
            !uuid(e.turn_id) ||
            !uuid(e.message_id) ||
            !Number.isSafeInteger(e.index) ||
            typeof e.delta !== "string"
          )
            return;
          row = {
            type: "batch",
            id: e.message_id,
            turn: e.turn_id,
            index: e.index,
            final: e.final === true,
            text: e.delta,
          };
          break;
        default:
          return;
      }
      mkdirSync(join(dir, "observations"), { mode: 0o700, recursive: true });
      const path = observerFile(dir, pid, reg.startedAt, e.session_id);
      // History lives in Claude's transcript. Retain only the current turn.
      const flag = ["start", "prompt", "end", "stop"].includes(row.type)
        ? "w"
        : "a";
      appendFileSync(path, JSON.stringify(row) + "\n", { mode: 0o600, flag });
      return;
    }
    pid = Number(
      execFileSync("/bin/ps", ["-p", String(pid), "-o", "ppid="], {
        encoding: "utf8",
        timeout: 500,
      }).trim(),
    );
  }
}
observe().catch(() => {});
