import { hash, verify, type Options } from "@node-rs/argon2";

const COMMON_OPTIONS = { algorithm: 2 } as const satisfies Options;

export async function hashPassword(plain: string): Promise<string> {
  return await hash(plain, COMMON_OPTIONS);
}

export async function verifyPassword(passwordHash: string, plain: string): Promise<boolean> {
  try { return await verify(passwordHash, plain); } catch { return false; }
}
