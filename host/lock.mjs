import {
  openSync,
  closeSync,
  writeFileSync,
  unlinkSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
/** Acquire the state directory before opening its ledger. Never mark another
 * running host's in-flight operations unknown. */
export function lockState(dir) {
  const path = join(dir, "host.pid");
  let fd;
  for (let i = 0; i < 2; i++) {
    try {
      fd = openSync(path, "wx", 0o600);
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const pid = Number(readFileSync(path, "utf8"));
      if (!Number.isSafeInteger(pid) || pid < 1)
        throw Error("配套程序启动锁正在初始化");
      try {
        process.kill(pid, 0);
      } catch (err) {
        if (err.code === "ESRCH") {
          unlinkSync(path);
          continue;
        }
        throw err;
      }
      throw Error("同一配套程序已经运行");
    }
  }
  if (fd === undefined) throw Error("启动锁冲突，请重试");
  writeFileSync(fd, String(process.pid));
  closeSync(fd);
  process.once("exit", () => {
    try {
      if (readFileSync(path, "utf8") === String(process.pid)) unlinkSync(path);
    } catch {}
  });
  const socket = join(dir, "admin.sock");
  try {
    unlinkSync(socket);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}
