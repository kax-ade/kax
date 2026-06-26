import { generateSymmetricKey } from "@cadre/crypto";

/** Manager-owned registry of per-session symmetric keys (K_s). */
export class SessionKeyStore {
  private readonly keys = new Map<string, string>();

  get(sessionId: string): string | undefined {
    return this.keys.get(sessionId);
  }

  ensure(sessionId: string): string {
    let key = this.keys.get(sessionId);
    if (key === undefined) {
      key = generateSymmetricKey();
      this.keys.set(sessionId, key);
    }
    return key;
  }

  set(sessionId: string, key: string): void {
    const existing = this.keys.get(sessionId);
    if (existing !== undefined && existing !== key) {
      throw new Error(`session key for ${sessionId} already set to a different value`);
    }
    this.keys.set(sessionId, key);
  }

  rotate(sessionId: string, key: string): void {
    this.keys.set(sessionId, key);
  }

  drop(sessionId: string): void {
    this.keys.delete(sessionId);
  }

  entries(): ReadonlyArray<readonly [string, string]> {
    return [...this.keys.entries()];
  }
}
