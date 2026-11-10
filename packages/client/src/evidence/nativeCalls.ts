import { EvidenceError } from "./schema.js";

interface Waiter { start: () => void; reject: (reason: unknown) => void }

/** One G17 frame lifetime. Teardown invalidates it permanently; a new frame gets a new coordinator. */
export class EvidenceNativeCalls {
  #active = false;
  #waiter: Waiter | undefined;
  #invalid = false;
  #abort = new AbortController();

  invalidate(): void {
    if (this.#invalid) return;
    this.#invalid = true;
    this.#abort.abort(new EvidenceError("revoked", "Native evidence frame was closed"));
    this.#waiter?.reject(this.#abort.signal.reason); this.#waiter = undefined;
  }

  sample<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    if (this.#invalid || this.#active || this.#waiter) return Promise.resolve(undefined);
    return this.execute(call);
  }

  user<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#invalid) return Promise.reject(new EvidenceError("revoked", "Native evidence frame was closed"));
    if (!this.#active) return this.execute(call);
    if (this.#waiter) return Promise.reject(new EvidenceError("busy", "A native control is already waiting"));
    return new Promise<T>((resolve, reject) => {
      this.#waiter = { start: () => { this.execute(call).then(resolve, reject); }, reject };
    });
  }

  private execute<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.#active = true;
    const signal = this.#abort.signal;
    let abort: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    const pending = Promise.resolve().then(() => {
      if (signal.aborted) throw signal.reason;
      return call(signal);
    });
    // Cancellation rejects observers immediately but cannot preempt a native call. Teardown must
    // actually close that native surface; no successor is started on this invalidated coordinator.
    void pending.finally(() => {
      signal.removeEventListener("abort", abort);
      this.#active = false;
      const next = this.#waiter; this.#waiter = undefined;
      if (next && !this.#invalid) next.start();
    }).catch(() => { /* The public race carries this rejection to its caller. */ });
    return Promise.race([pending, cancelled]);
  }
}
