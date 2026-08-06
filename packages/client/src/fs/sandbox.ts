// Pure path sandboxing: normalize and ensure a path stays within a root dir.
// No Node path module (browser/jsdom safe) - operate on forward-slash strings.

export function normalize(p: string): string {
  const slashed = p.replace(/\\/g, "/");
  const isAbs = /^([a-zA-Z]:)?\//.test(slashed);
  const drive = /^[a-zA-Z]:/.exec(slashed)?.[0] ?? "";
  const body = drive ? slashed.slice(drive.length) : slashed;
  const out: string[] = [];
  for (const seg of body.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) { out.push(".."); } else if (out[out.length - 1] === "..") { out.push(".."); } else { out.pop(); }
    } else {
      out.push(seg);
    }
  }
  return drive + (isAbs ? "/" : "") + out.join("/");
}

export function isUnderRoot(root: string, path: string): boolean {
  const r = normalize(root);
  const p = normalize(path);
  return p === r || p.startsWith(r.endsWith("/") ? r : r + "/");
}

export function assertUnderRoot(root: string, path: string): string {
  const p = normalize(path);
  if (!isUnderRoot(root, p)) {
    throw new Error(`path escapes session cwd: ${path}`);
  }
  return p;
}
