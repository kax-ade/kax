// @vitest-environment node
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it } from "vitest";
import { build, type Rollup } from "vite";
import { bundleFbxWorker, fbxWorkerSource, singleWorkerSource } from "../../plugin-fbx-worker";

const directories: string[] = [];
const fixture = () => { const dir = mkdtempSync(join(tmpdir(), "cadre-fbx-worker-source-")); directories.push(dir); return dir; };
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("bundles a classic worker with the public Vite API without emitted files or imports", async () => {
  const dir = fixture(), entry = join(dir, "worker.js");
  writeFileSync(entry, "import { answer } from './dependency.js'; self.onmessage = () => self.postMessage(answer);");
  writeFileSync(join(dir, "dependency.js"), "export const answer = 42;");
  const code = Buffer.from(await bundleFbxWorker(entry), "base64").toString("utf8");
  const replies: unknown[] = [], self = { onmessage: undefined as (() => void) | undefined, postMessage: (reply: unknown) => replies.push(reply) };
  runInNewContext(code, { self }); self.onmessage!();
  expect(replies).toEqual([42]); expect(existsSync(join(dir, "dist"))).toBe(false);
});

it("resolves the targeted query to embedded source rather than Vite's Worker wrapper", async () => {
  const dir = fixture(), entry = join(dir, "worker.js"), host = join(dir, "host.js");
  writeFileSync(entry, "self.onmessage = () => self.postMessage('ready');");
  writeFileSync(host, "import source from './worker.js?cadre-worker-source'; globalThis.workerBytes = source;");
  const result = await build({ configFile: false, root: dir, publicDir: false, logLevel: "error", plugins: [fbxWorkerSource(entry)], build: { write: false, minify: false, lib: { entry: host, name: "Host", formats: ["iife"] } } });
  if (!Array.isArray(result) && !("output" in result)) throw new Error("Unexpected watcher");
  const context: { workerBytes?: string } = {};
  runInNewContext(singleWorkerSource(result), context);
  expect(Buffer.from(context.workerBytes!, "base64").toString("utf8")).toContain("ready");
  expect(existsSync(join(dir, "dist"))).toBe(false);
});

it("refuses other entrypoints using the targeted worker-source query", async () => {
  const dir = fixture(), entry = join(dir, "worker.js"), host = join(dir, "host.js");
  writeFileSync(entry, "self.onmessage = () => {};");
  writeFileSync(join(dir, "other.js"), "self.onmessage = () => {};");
  writeFileSync(host, "import source from './other.js?cadre-worker-source'; globalThis.workerBytes = source;");
  await expect(build({ configFile: false, root: dir, publicDir: false, logLevel: "silent", plugins: [fbxWorkerSource(entry)], build: { write: false, lib: { entry: host, name: "Host", formats: ["iife"] } } })).rejects.toThrow(/Only the bundled FBX worker/);
});

it("refuses extra chunks, emitted assets, external or dynamic imports and referenced files", () => {
  const chunk = { type: "chunk", code: "self.onmessage=()=>{}", imports: [], dynamicImports: [], referencedFiles: [] };
  const output = (items: unknown[]) => ({ output: items }) as Rollup.RollupOutput;
  expect(singleWorkerSource(output([chunk]))).toBe(chunk.code);
  for (const items of [[], [chunk, chunk], [chunk, { type: "asset" }], [{ ...chunk, imports: ["external"] }], [{ ...chunk, dynamicImports: ["chunk.js"] }], [{ ...chunk, referencedFiles: ["texture.png"] }]]) {
    expect(() => singleWorkerSource(output(items))).toThrow(/one self-contained/);
  }
  expect(() => singleWorkerSource([output([chunk]), output([chunk])])).toThrow(/one self-contained/);
});
