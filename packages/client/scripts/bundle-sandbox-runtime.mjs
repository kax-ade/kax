#!/usr/bin/env node
/** Copy the process sandbox runtime and its native helpers into the desktop resources. */
import { cp, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(PACKAGE_DIR, "..", "..");
export const SANDBOX_RUNTIME_RESOURCE_DIR = "sandbox-runtime";
export const SANDBOX_RUNTIME_PACKAGE_DIR = join(
  REPO_ROOT,
  "packages",
  "claude-host",
  "node_modules",
  "@anthropic-ai",
  "sandbox-runtime",
);

export const SANDBOX_RUNTIME_RESOURCES = {
  [`${SANDBOX_RUNTIME_RESOURCE_DIR}/`]: `${SANDBOX_RUNTIME_RESOURCE_DIR}/`,
};

const require = createRequire(import.meta.url);

async function dependencyRoot(name, packageRoot) {
  const entry = await realpath(require.resolve(name, { paths: [packageRoot] }));
  let current = dirname(entry);
  while (current !== dirname(current)) {
    const packageJson = join(current, "package.json");
    try {
      const manifest = JSON.parse(await readFile(packageJson, "utf8"));
      if (manifest.name === name) return current;
    } catch {
      // Keep walking until the package root is found.
    }
    current = dirname(current);
  }
  throw new Error(`could not locate the installed sandbox dependency ${name}`);
}

async function bundleDependencies(destination) {
  const manifest = JSON.parse(await readFile(join(SANDBOX_RUNTIME_PACKAGE_DIR, "package.json"), "utf8"));
  const packageRoot = await realpath(SANDBOX_RUNTIME_PACKAGE_DIR);
  const nodeModules = join(destination, "node_modules");
  await rm(nodeModules, { recursive: true, force: true });
  await mkdir(nodeModules, { recursive: true });
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const source = await dependencyRoot(name, packageRoot);
    const target = join(nodeModules, name);
    await mkdir(dirname(target), { recursive: true });
    await cp(source, target, { recursive: true, dereference: true });
  }
}

export async function bundleSandboxRuntime(destination = join(PACKAGE_DIR, "src-tauri", SANDBOX_RUNTIME_RESOURCE_DIR)) {
  const sourceDist = join(SANDBOX_RUNTIME_PACKAGE_DIR, "dist");
  const sourceVendor = join(SANDBOX_RUNTIME_PACKAGE_DIR, "vendor");
  const targetDist = join(destination, "dist");
  const targetVendor = join(destination, "vendor");
  try {
    await mkdir(destination, { recursive: true });
    await rm(targetDist, { recursive: true, force: true });
    await rm(targetVendor, { recursive: true, force: true });
    await cp(sourceDist, targetDist, { recursive: true });
    await cp(sourceVendor, targetVendor, { recursive: true });
    await cp(join(SANDBOX_RUNTIME_PACKAGE_DIR, "package.json"), join(destination, "package.json"));
    await cp(join(SANDBOX_RUNTIME_PACKAGE_DIR, "LICENSE"), join(destination, "LICENSE"));
    await bundleDependencies(destination);
  } catch (cause) {
    throw new Error(
      `could not bundle @anthropic-ai/sandbox-runtime; run pnpm install --frozen-lockfile first: ${cause}`,
      { cause },
    );
  }
  return destination;
}
