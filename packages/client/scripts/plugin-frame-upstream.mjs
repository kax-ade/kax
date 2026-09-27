// The patches applied to an upstream plugin client on its way into its plugin frame.
//
// Both upstream clients ask questions with `window.prompt` / `window.confirm`. Both are dead where a
// frame runs: a sandboxed iframe without `allow-modals` ignores them, and the desktop shell's WebKit
// view (wry 0.55) ships no JavaScript-dialog delegate at all, so even the main window gets
// `null`/`false` back silently. Every call site sits in a function that is, or can be made, `async`,
// so each becomes an `await` on the frame's own dialog (`__cadreDialogs`, installed by the plugin's
// `browser.tsx` before the upstream script runs). Every replacement is counted: an upstream release
// that moves or adds a call site fails the build here instead of shipping a button that does nothing.
const PATCHES = {
  // `dsh-game-asset-studio/client`
  "cadre.asset-studio": [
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
  ],
  // `ui-studio/client`
  "cadre.ui-studio": [
    // `createBlank`, a `useCallback(async () => …)`: the name of a new blank layout.
    { from: /window\.prompt\("Layout name", "New screen"\)/g, to: '(await __cadreDialogs.prompt("Layout name", "New screen"))', count: 1 },
    // `exportDesign`, `async (send) => …`: replacing a non-empty composer draft. The frame's draft is
    // always empty (`browser.tsx`), so this never opens; patched so the upstream check stays intact.
    {
      from: /window\.confirm\("Replace the current unsent conversation draft with this UI Studio task\?"\)/g,
      to: '(await __cadreDialogs.confirm("Replace the current unsent conversation draft with this UI Studio task?"))',
      count: 1,
    },
  ],
  // `pbr-render/client`: the engine and every fetch are supplied by CADRE's byte bridge.
  "cadre.3d-previewer": [
    {
      from: /function loadThree\(\) \{\n {6}const url =/g,
      to: "function loadThree() {\n      if (window.__PBRRenderAssets__?.THREE) return Promise.resolve(window.__PBRRenderAssets__);\n      const url =",
      count: 1,
    },
    {
      from: /if \(raw\.startsWith\(FILE_BASE \+ "\/"\)\) return raw;/g,
      to: 'if (raw.startsWith("/__cadre_pbr/") || (raw.startsWith("/") && raw.includes("/files/"))) return raw;',
      count: 1,
    },
  ],
};

/**
 * @param {string} frame the frame's `plugin` in `plugin-frames.json`
 * @param {string} source the upstream client script, verbatim
 */
export function patchUpstream(frame, source) {
  const patches = PATCHES[frame === "cadre.gear-zero-assets" ? "cadre.3d-previewer" : frame]?.slice();
  if (patches === undefined) throw new Error(`plugin frame: no upstream patch table for ${frame}`);
  if (frame === "cadre.gear-zero-assets") patches.push({
    // FBXLoader resolves the model before embedded textures finish decoding.
    from: / {10}const fbx = await new FBXLoader\(\)\.loadAsync\(url\);\n {10}root = fbx;/g,
    to: `          const manager = new THREE.LoadingManager();
          const texturesReady = new Promise(resolve => { manager.onLoad = resolve; cleanupTasks.push(resolve); });
          manager.onError = resource => failedResources.add(/^(blob:|data:)/.test(resource) ? "embedded image" : resource.split("/").pop() || resource);
          const fbx = await new FBXLoader(manager).loadAsync(url);
          root = fbx;
          await texturesReady;`,
    count: 1,
  }, {
    from: / {6}onResize\(\);\n\n {6}} catch/g,
    to: "      onResize();\n      container._pbrSnapshot = () => { renderer.setPixelRatio(1); renderer.setSize(320, 240, false); camera.aspect = 4 / 3; root.updateMatrixWorld(true); root.traverse(object => { if (object.isSkinnedMesh) { object.computeBoundingBox(); object.computeBoundingSphere(); } }); frameScene(THREE, camera, controls, root); renderer.render(scene, camera); return renderer.domElement.toDataURL(\"image/png\"); };\n      cleanupTasks.push(() => { delete container._pbrSnapshot; renderer.forceContextLoss(); });\n\n      } catch",
    count: 1,
  });
  let out = source;
  for (const { from, to, count } of patches) {
    const seen = [...out.matchAll(from)].length;
    if (seen !== count) throw new Error(`plugin frame ${frame}: expected ${count} upstream site(s) for ${from}, found ${seen}; re-check the patch against this upstream release`);
    out = out.replace(from, to);
  }
  if (/window\.(prompt|confirm|alert)\(/.test(out)) throw new Error(`plugin frame ${frame}: the upstream client still calls a window dialog after patching`);
  return out;
}
