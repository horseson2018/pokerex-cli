import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./viewport.lua", import.meta.url));

// Each authenticated phone connection orders its own geometry changes. Older
// in-flight layout or cleanup requests must never replace the active target.
export class TerminalViewports {
  constructor(server, timeout = 16000) {
    this.server = server;
    this.timeout = timeout;
    this.devices = new Map();
  }

  update(id, target, seq, size) {
    if (!Number.isSafeInteger(seq) || seq < 1)
      throw Error("无效的终端尺寸序号");
    if (
      size &&
      (!Number.isInteger(size.columns) ||
        size.columns < 2 ||
        size.columns > 512 ||
        !Number.isInteger(size.rows) ||
        size.rows < 1 ||
        size.rows > 256)
    ) {
      throw Error("无效的终端尺寸");
    }
    let view = this.devices.get(id);
    if (view && seq < view.seq) return;
    if (view && seq === view.seq) {
      if (
        !size ||
        !view.sized ||
        target.session !== view.session ||
        target.block !== view.block ||
        view.failed
      )
        return;
      if (view.worker) {
        this.renew(view);
        return;
      }
    }
    const samePane =
      size &&
      view?.worker &&
      view.session === target.session &&
      view.block === target.block;
    if (!samePane) {
      this.clear(id);
      view = { session: target.session, block: target.block, seq };
      this.devices.set(id, view);
    }
    view.seq = seq;
    view.sized = !!size;
    if (!size) return;
    if (!samePane) {
      const worker = spawn(
        "rex",
        [
          "--autostart=false",
          "-S",
          this.server,
          "do",
          "-s",
          target.session,
          "-b",
          target.block,
          script,
          "--args",
          JSON.stringify({ session: target.session, block: target.block }),
        ],
        { stdio: ["pipe", "ignore", "ignore"] },
      );
      view.worker = worker;
      worker.stdin.on("error", () => {});
      const exited = () => {
        if (view.worker === worker) {
          view.failed = true;
          clearTimeout(view.timer);
          view.worker = undefined;
        }
      };
      worker.once("error", exited);
      worker.once("close", exited);
    }
    const command = size.take === true ? "take " : "";
    view.worker.stdin.write(command + size.columns + " " + size.rows + "\n");
    this.renew(view);
  }

  renew(view) {
    clearTimeout(view.timer);
    view.timer = setTimeout(() => this.release(view), this.timeout);
    view.timer.unref();
  }

  release(view) {
    clearTimeout(view.timer);
    view.worker?.stdin.end();
    view.worker = undefined;
  }

  clear(id) {
    const view = this.devices.get(id);
    if (view) this.release(view);
    this.devices.delete(id);
  }
}
