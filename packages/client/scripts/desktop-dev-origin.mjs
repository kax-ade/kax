/** @param {number | undefined} port @param {number} expected */
export function assertDesktopDevPort(port, expected) {
  if (port !== expected) {
    throw new Error(`CADRE desktop dev requires http://localhost:${expected}. The relay does not allow other dev origins, so machines and workspaces would not load. Free port ${expected} and remove the dev port override.`);
  }
}
