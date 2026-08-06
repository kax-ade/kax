import { generateSymmetricKey } from "@cadre/crypto";

/** Manager-owned registry of per-session symmetric keys (K_s) and their key epochs. */
export class SessionKeyStore {
  private readonly keys = new Map<string, string>();
  /** Archive key epoch each live key belongs to; absent means epoch 0. */
  private readonly epochs = new Map<string, number>();

  /**
   * The epoch the current key belongs to. Grants are stamped with it so a grantee
   * accumulates one grant per epoch instead of having the previous one overwritten.
   */
  keyIdOf(sessionId: string): number {
    return this.epochs.get(sessionId) ?? 0;
  }

  /**
   * Whether the epoch for this session is known yet. Grants must not be published
   * before it is: a resumed archive claims a fresh epoch, so publishing at the default
   * 0 would hand grantees a grant claiming the new key belongs to epoch 0 - which the
   * old key sealed - and leave the claimed epoch with no grant at all.
   */
  hasKeyId(sessionId: string): boolean {
    return this.epochs.has(sessionId);
  }

  setKeyId(sessionId: string, keyId: number): void {
    this.epochs.set(sessionId, keyId);
  }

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

  rotate(sessionId: string, key: string, keyId?: number): void {
    this.keys.set(sessionId, key);
    if (keyId !== undefined) this.epochs.set(sessionId, keyId);
  }

  drop(sessionId: string): void {
    this.keys.delete(sessionId);
    this.epochs.delete(sessionId);
  }

  entries(): ReadonlyArray<readonly [string, string]> {
    return [...this.keys.entries()];
  }
}
