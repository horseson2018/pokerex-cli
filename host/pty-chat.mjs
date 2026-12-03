import { isAbsolute } from "node:path";
import { hexHash } from "./security.mjs";

const deny = (message) => Object.assign(Error(message), { definite: true });

export async function ptySend({
  rex,
  target,
  text = "",
  imagePaths = [],
  mode = "send",
}) {
  if (typeof text !== "string" || text.length > 32000)
    throw deny("消息为空或过长");
  if (mode !== "send" && mode !== "steer") throw deny("无效发送模式");
  if (!Array.isArray(imagePaths) || imagePaths.length > 4)
    throw deny("无效图片附件");
  for (const path of imagePaths) {
    if (
      typeof path !== "string" ||
      !isAbsolute(path) ||
      /[\p{Cc}\u2028\u2029]/u.test(path) ||
      path.split("/").includes("..")
    )
      throw deny("无效图片路径");
  }
  // A chat message must not inject PTY keys or close its paste envelope.
  if (/[^\P{Cc}\t\r\n]/u.test(text)) throw deny("消息含终端控制字符");
  const message = imagePaths.length
    ? imagePaths.join("\n") + (text.trim() ? "\n\n" + text : "\n请查看以上图片")
    : text;
  if (!message.trim() || message.length > 32000) throw deny("消息为空或过长");
  await rex.sendBracketed(target, message);
  return { sent: true };
}

export async function ptyInterrupt({ rex, target, agent }) {
  const key = ["Claude Code", "Codex", "agy"].includes(agent)
    ? "escape"
    : "ctrl+c";
  await rex.input(target, { key });
  return { sent: true };
}

export async function ptyAnswer({ rex, target, expectedFrameID, key, text }) {
  const frame = await rex.screen(target);
  if (hexHash(JSON.stringify(frame)) !== expectedFrameID)
    throw deny("原终端画面已变化，请核对后重试");
  // Rex send-key handles named keys. A printable TUI shortcut (1/y/n) is
  // one literal keystroke, with no additional Enter.
  if (text != null) {
    if (typeof text !== "string" || !text.length || text.length > 8192)
      throw deny("无效终端输入");
    await rex.input(target, { text });
  } else if (typeof key === "string" && /^[a-z0-9]$/i.test(key)) {
    await rex.input(target, { text: key });
  } else {
    if (typeof key !== "string" || !key) throw deny("缺少审批输入");
    await rex.input(target, { key });
  }
  return { sent: true };
}
