// The one patch applied to the upstream studio client on its way into the plugin frame.
//
// `dsh-game-asset-studio/client` asks for a project name with `window.prompt` and confirms an
// archive or a removal with `window.confirm`. Both are dead where this frame runs: a sandboxed
// iframe without `allow-modals` ignores them, and the desktop shell's WebKit view (wry 0.55) ships
// no JavaScript-dialog delegate at all, so even the main window gets `null`/`false` back silently.
// The four call sites all sit in functions that are, or can be made, `async`, so each becomes an
// `await` on the frame's own dialog (`__cadreDialogs`, installed by `browser.tsx` before this
// script runs). Every replacement is counted: an upstream release that moves or adds a call site
// fails the build here instead of shipping a button that does nothing.
const REPLACEMENTS = [
  // `createProject` and `renameCurrent`: both `async () => { const name = window.prompt(…` already.
  { from: /const name = window\.prompt\(/g, to: "const name = await __cadreDialogs.prompt(", count: 2 },
  // `archiveCurrent`, already async.
  { from: /if \(!project \|\| !window\.confirm\(t\.confirmArchive\)\) return;/g, to: "if (!project || !(await __cadreDialogs.confirm(t.confirmArchive))) return;", count: 1 },
  // `removeFromDetails` is synchronous upstream; it becomes async, which its one caller (an onClick) tolerates.
  {
    from: /const removeFromDetails = \(\) => \{\n(\s*)if \(!detailsNode \|\| !window\.confirm\(t\.confirmRemove\)\) return;/g,
    to: "const removeFromDetails = async () => {\n$1if (!detailsNode || !(await __cadreDialogs.confirm(t.confirmRemove))) return;",
    count: 1,
  },
];

/** @param {string} source the upstream client script, verbatim */
export function patchUpstreamDialogs(source) {
  let out = source;
  for (const { from, to, count } of REPLACEMENTS) {
    const seen = [...out.matchAll(from)].length;
    if (seen !== count) throw new Error(`plugin frame: expected ${count} upstream site(s) for ${from}, found ${seen}; re-check the patch against this dsh-game-asset-studio release`);
    out = out.replace(from, to);
  }
  if (/window\.(prompt|confirm|alert)\(/.test(out)) throw new Error("plugin frame: the upstream client still calls a window dialog after patching");
  return out;
}
