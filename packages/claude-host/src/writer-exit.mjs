import { spawn } from "node:child_process";

/** Observe the SDK's actual Claude child, rather than mistaking this Node host's exit for it. */
export class WriterExitTracker {
  #exits = [];
  #sealed = false;

  spawn = ({ command, args, cwd, env, signal }) => {
    if (this.#sealed) throw new Error("managed writer admission has closed");
    const child = spawn(command, args, {
      cwd, env, signal, stdio: ["pipe", "pipe", "inherit"], windowsHide: true,
    });
    this.#exits.push(new Promise((resolve) => {
      child.once("exit", () => resolve(true));
      child.once("error", () => {
        // Abort can emit error while a real child is still alive. Only an actual failed spawn
        // has no pid; every other error still requires the child's exit event.
        if (child.pid === undefined) resolve(false);
      });
    }));
    return child;
  };

  async observed() {
    this.#sealed = true;
    if (this.#exits.length === 0) return false;
    return (await Promise.all(this.#exits)).every(Boolean);
  }
}
