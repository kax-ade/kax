import { dirname, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { build, normalizePath, type Plugin, type Rollup } from "vite";

const QUERY = "?cadre-worker-source";
const VIRTUAL_ID = "\0cadre-fbx-worker-source";

/** A worker in an opaque frame cannot fetch another chunk or an emitted asset. */
export function singleWorkerSource(result: Rollup.RollupOutput | Rollup.RollupOutput[]): string {
  const bundles = Array.isArray(result) ? result : [result];
  const output = bundles.length === 1 ? bundles[0]?.output : undefined;
  const chunk = output?.length === 1 ? output[0] : undefined;
  if (chunk?.type !== "chunk" || chunk.imports.length || chunk.dynamicImports.length || chunk.referencedFiles.length) {
    throw new Error("The FBX worker must bundle to one self-contained classic script.");
  }
  return chunk.code;
}

/** Use Vite's public build API, without this frame config or its worker wrapper. */
export async function bundleFbxWorker(entry: string): Promise<string> {
  const result = await build({
    configFile: false,
    root: dirname(entry),
    publicDir: false,
    logLevel: "error",
    build: {
      write: false,
      target: "es2022",
      sourcemap: false,
      minify: "esbuild",
      lib: { entry, name: "CadreFbxWorker", formats: ["iife"] },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  if (!Array.isArray(result) && !("output" in result)) throw new Error("The FBX worker build cannot run in watch mode.");
  return Buffer.from(singleWorkerSource(result), "utf8").toString("base64");
}

/** Export bytes, leaving Blob URL ownership to the converter rather than Vite's inline wrapper. */
export function fbxWorkerSource(entry: string): Plugin {
  const workerEntry = normalizePath(realpathSync(resolve(entry)));
  let source: Promise<string> | undefined;
  return {
    name: "cadre-fbx-worker-source",
    enforce: "pre",
    async resolveId(id, importer) {
      if (!id.endsWith(QUERY)) return;
      const target = await this.resolve(id.slice(0, -QUERY.length), importer, { skipSelf: true });
      if (!target || normalizePath(target.id) !== workerEntry) throw new Error("Only the bundled FBX worker may request classic worker source.");
      return VIRTUAL_ID;
    },
    async load(id) {
      if (id !== VIRTUAL_ID) return;
      source ??= bundleFbxWorker(workerEntry);
      return `export default ${JSON.stringify(await source)};`;
    },
  };
}
