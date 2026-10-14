import { mkdir, writeFile } from "node:fs/promises";
import {
  MODELS_ARTIFACT,
  PROVIDERS_ARTIFACT,
  PROVIDER_PLUGINS_DIR,
  VARIANTS,
  buildArtifact,
  serialise,
  serialiseModels,
  serialiseProviderPlugins,
  serialiseProviders,
} from "./build.js";
import { collectSchemas } from "./emit.js";

/**
 * Writes the committed artifacts. The only file in `schema/` that touches disk.
 *
 * A separate entry point rather than an `import.meta.url === argv[1]` guard inside
 * `build.ts`: such a guard compares strings that a symlinked or differently-cased
 * invocation path can make differ, and when it fails to fire the script exits 0 having
 * written nothing — a silent no-op that would leave a stale artifact passing review. (The
 * commonly-copied form of that guard is in fact already broken on Windows: hand-rolling
 * `file://` + a separator swap yields `file://C:/...` where `import.meta.url` is
 * `file:///C:/...`.) With the side effect in its own module there is no condition to get
 * wrong: importing `build.ts` never writes, and running this always does.
 */
const OUT = new URL("./generated/", import.meta.url);

await mkdir(OUT, { recursive: true });
// Collected once, so both artifacts describe the same reading of the barrel.
const schemas = await collectSchemas();
for (const [variant, file] of VARIANTS) {
  const artifact = await buildArtifact(variant, schemas);
  await writeFile(new URL(file, OUT), serialise(artifact), "utf8");
  console.log(`wrote ${file}: ${Object.keys(artifact.$defs).length} $defs`);
}
// The built-in model floor, which is a data table rather than a schema — see `MODELS_ARTIFACT`.
await writeFile(new URL(MODELS_ARTIFACT, OUT), serialiseModels(), "utf8");
console.log(`wrote ${MODELS_ARTIFACT}`);
// The built-in provider descriptors, likewise a data table — see `PROVIDERS_ARTIFACT`.
await writeFile(new URL(PROVIDERS_ARTIFACT, OUT), serialiseProviders(), "utf8");
console.log(`wrote ${PROVIDERS_ARTIFACT}`);
// The built-in provider plugins' manifests, which the daemon embeds — see `PROVIDER_PLUGINS_DIR`.
const providerPlugins = new URL(`${PROVIDER_PLUGINS_DIR}/`, OUT);
await mkdir(providerPlugins, { recursive: true });
for (const [file, bytes] of serialiseProviderPlugins()) {
  await writeFile(new URL(file, providerPlugins), bytes, "utf8");
  console.log(`wrote ${PROVIDER_PLUGINS_DIR}/${file}`);
}
