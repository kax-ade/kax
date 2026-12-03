import { isUnderRoot, normalizePath } from "@cadre/protocol";

export { isUnderRoot };

export function normalize(path: string): string {
  return normalizePath(path);
}

export function assertUnderRoot(root: string, path: string): string {
  const p = normalize(path);
  if (!isUnderRoot(root, p)) {
    throw new Error(`path escapes session cwd: ${path}`);
  }
  return p;
}
