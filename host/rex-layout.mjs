import { isAbsolute } from "node:path";

const fail = (message) => Object.assign(Error(message), { definite: true });
const descriptions = {
  "/clear": "开始新对话",
  "/compact": "压缩当前对话上下文",
  "/context": "查看上下文用量",
  "/diff": "查看工作区改动",
  "/help": "查看可用命令",
  "/model": "选择模型",
  "/plan": "进入规划模式",
  "/review": "审查代码改动",
  "/status": "查看会话状态",
};

export function slashCommandsFor(agent) {
  let names;
  switch (agent) {
    case "Claude Code":
      names = ["/compact", "/clear", "/status", "/model", "/plan", "/help"];
      break;
    case "Codex":
      names = ["/compact", "/status", "/review", "/model", "/plan", "/diff"];
      break;
    case "agy":
      names = ["/compact", "/clear", "/context", "/model", "/plan", "/diff", "/help"];
      break;
    default:
      return [];
  }
  return names.map((name) => ({ name, description: descriptions[name] }));
}

function targetId(value, message) {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(value))
    throw fail(message);
  return value;
}

// The host router supplies the pane's observed cwd after checking its target.
function workingDirectory(cwd) {
  if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0"))
    throw fail("缺少有效的窗格工作目录");
  return cwd;
}

function layoutLabel(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 100 ||
    /^-|[\x00-\x1f\x7f]/.test(value)
  )
    throw fail("标签页名称无效");
  return value;
}

function layoutCommand(command) {
  if (command === undefined) return [];
  const argv = Array.isArray(command) ? command : [command];
  if (argv.length !== 1 || !["claude", "codex", "agy"].includes(argv[0]))
    throw fail("仅支持启动 Claude Code、Codex 或 agy");
  return ["--shell=none", "--", ...argv];
}

async function newWindow(rex, session, args, labelFirstPane = false) {
  const command = layoutCommand(args.command);
  const label = layoutLabel(args.label);
  const result = await rex.json(
    "window",
    "new",
    (labelFirstPane ? undefined : label) ?? command.at(-1) ?? "shell",
    "-s",
    session,
    "-c",
    workingDirectory(args.cwd),
    "--json",
    ...command,
  );
  if (labelFirstPane && label) {
    try {
      const block = targetId(result.block_ids?.[0], "窗格标识无效");
      await rex.raw("block", "rename", "-s", session, block, label);
    } catch (e) {
      return { ...result, labelError: e.message };
    }
  }
  return result;
}

async function focusMac(rex, session) {
  const result = await rex.json("client", "ls", "--json");
  const clients = (Array.isArray(result) ? result : (result.clients ?? [])).filter(
    (client) =>
      client.info?.kind === "app" &&
      client.info.platform === "macos" &&
      client.connection_state === "connected" &&
      client.client_id,
  );
  const client = clients.find((item) => item.session_ids?.includes(session)) ?? clients[0];
  if (!client) throw fail("未找到已连接的 Mac Rex 客户端，请在 Mac 打开 Rex 后重试");
  const clientId = targetId(client.client_id, "Mac Rex 客户端标识无效");
  await rex.raw("-C", clientId, "do", "session.select", "session_id=" + session);
  return { ok: true, clientId };
}

export async function handleRexLayoutRpc(kind, args, rex, firstPane = false) {
  if (kind === "rexSlashCommands") return { commands: slashCommandsFor(args?.agent) };
  const session = targetId(args?.session, "会话标识无效");
  switch (kind) {
    case "rexFocusMac":
      return focusMac(rex, session);
    case "rexNewWindow":
      return newWindow(rex, session, args);
    case "rexSplitPane": {
      if (!["right", "below"].includes(args.direction)) throw fail("仅支持向右或向下分屏");
      if (firstPane) return newWindow(rex, session, args, true);
      const block = targetId(args.block, "窗格标识无效");
      const label = layoutLabel(args.label);
      return rex.json(
        "split",
        "-s",
        session,
        "-b",
        block,
        "--split=" + args.direction,
        "-c",
        workingDirectory(args.cwd),
        "--json",
        ...(label === undefined ? [] : ["--label", label]),
        ...layoutCommand(args.command),
      );
    }
    case "rexZoomPane": {
      const block = targetId(args.block, "窗格标识无效");
      if (typeof args.on !== "boolean") throw fail("请指定窗格是否最大化");
      await rex.raw("zoom", "-s", session, block, args.on ? "--on" : "--off");
      return { ok: true, on: args.on };
    }
    case "rexCloseSession":
      await rex.raw("session", "kill", "--", session);
      return { ok: true, session };
    case "rexCloseWindow": {
      const window = targetId(args.window, "标签页标识无效");
      await rex.raw("window", "close", "-s", session, "--", window);
      return { ok: true, session, window };
    }
    case "rexClosePane": {
      const block = targetId(args.block, "窗格标识无效");
      await rex.raw("block", "close", "-s", session, "--", block);
      return { ok: true, session, block };
    }
    default:
      throw fail("未知 Rex 布局操作");
  }
}
