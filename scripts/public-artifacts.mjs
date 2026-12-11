import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const RANGE_TIMEOUT_MS = 120_000;
const TRANSFER_TIMEOUT_MS = 600_000;
const PLATFORMS = new Map([
  ["windows-x86_64", [/-setup\.exe$/, /-setup\.exe$/]],
  ["darwin-aarch64", [/\.dmg$/, /\.app\.tar\.gz$/]],
  ["linux-x86_64", [/\.AppImage$/, /\.AppImage$/]],
]);

async function json(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function planPublicArtifacts({ artifacts, site, manifest, version, base }) {
  const publicBase = new URL(base);
  if (publicBase.protocol !== "https:" || publicBase.href !== base
      || publicBase.username || publicBase.password || /[?#]/.test(base)
      || !publicBase.pathname.endsWith("/v" + version)) {
    throw new Error("public base must be a versioned HTTPS URL without credentials, query or fragment");
  }
  const [downloads, updates, original] = await Promise.all([
    json(join(site, "downloads.json")),
    json(join(site, "latest.json")),
    json(manifest),
  ]);
  if ([downloads, updates, original].some((index) => index.version !== version)) {
    throw new Error("release indexes disagree with the version being published");
  }
  if (downloads.platforms.length !== PLATFORMS.size
      || Object.keys(updates.platforms).length !== PLATFORMS.size) {
    throw new Error("public delivery requires all three platform builds");
  }

  const payloads = new Map();
  function add(id, file, url, suffix) {
    if (!/^[a-zA-Z0-9._ -]+$/.test(file) || !suffix.test(file)
        || url !== base + "/" + encodeURIComponent(file)) {
      throw new Error("unexpected public artifact in " + id + " index");
    }
    payloads.set(file, { file, url, id });
  }

  for (const [id, [installerSuffix, updaterSuffix]] of PLATFORMS) {
    const download = downloads.platforms.find((platform) => platform.id === id);
    const update = updates.platforms[id];
    const source = original.platforms[id];
    if (!download || !update || !source?.signature || update.signature !== source.signature) {
      throw new Error("missing installer or matching updater signature for " + id);
    }
    const updateFile = decodeURIComponent(new URL(source.url).pathname.split("/").pop());
    if (id !== "darwin-aarch64" && updateFile !== download.file) {
      throw new Error("installer and updater assets differ for " + id);
    }
    add(id, download.file, download.url, installerSuffix);
    add(id, updateFile, update.url, updaterSuffix);
  }
  if (payloads.size !== 4) throw new Error("expected four distinct public artifacts");

  return Promise.all([...payloads.values()].map(async ({ file, url, id }) => {
    const root = join(artifacts, id);
    const matches = (await readdir(root, { recursive: true })).filter((entry) => basename(entry) === file);
    if (matches.length !== 1) throw new Error("expected one build output for " + file);
    const path = join(root, matches[0]);
    const info = await stat(path);
    if (!info.isFile() || info.size === 0) throw new Error("empty or invalid release artifact " + file);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return { path, file, url, size: info.size, digest: hash.digest("hex") };
  }));
}

export async function verifyPublicArtifact(
  { url, file, size, digest },
  { rangeTimeoutMs = RANGE_TIMEOUT_MS, downloadTimeoutMs = TRANSFER_TIMEOUT_MS } = {},
) {
  const request = (headers, timeoutMs) => fetch(url, {
    headers: { "Accept-Encoding": "identity", ...headers },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const range = await request({ Range: "bytes=0-0" }, rangeTimeoutMs);
  if (range.status !== 206 || range.headers.get("content-range") !== "bytes 0-0/" + size) {
    await range.body?.cancel();
    throw new Error("anonymous range check failed for " + file + " (HTTP " + range.status + ")");
  }
  let rangeSize = 0;
  for await (const chunk of range.body) {
    rangeSize += chunk.length;
    if (rangeSize > 1) break;
  }
  if (rangeSize !== 1) throw new Error("invalid range body for " + file);

  const download = await request({}, downloadTimeoutMs);
  if (download.status !== 200) {
    await download.body?.cancel();
    throw new Error("anonymous download failed for " + file + " (HTTP " + download.status + ")");
  }
  const hash = createHash("sha256");
  let received = 0;
  for await (const chunk of download.body) {
    received += chunk.length;
    if (received > size) throw new Error("public download is larger than the build for " + file);
    hash.update(chunk);
  }
  if (received !== size || hash.digest("hex") !== digest) {
    throw new Error("public download does not match the build for " + file);
  }
}

async function main([artifacts, site, manifest, version, base, mode]) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("unexpected release version");
  if (mode !== undefined && mode !== "--plan-only") throw new Error("unknown public artifact mode");
  const build = await planPublicArtifacts({ artifacts, site, manifest, version, base });
  if (mode === "--plan-only") {
    for (const { file, digest } of build) console.log(digest + "  " + file);
    return;
  }
  const { ARTIFACT_S3_ENDPOINT, ARTIFACT_S3_BUCKET, ARTIFACT_S3_PREFIX, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY } = process.env;
  if (!ARTIFACT_S3_ENDPOINT || !ARTIFACT_S3_BUCKET || !AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY) {
    throw new Error("public delivery needs an S3 endpoint, bucket and publishing credential");
  }
  const endpoint = new URL(ARTIFACT_S3_ENDPOINT);
  if (endpoint.protocol !== "https:" || (ARTIFACT_S3_ENDPOINT !== endpoint.origin
      && ARTIFACT_S3_ENDPOINT !== endpoint.origin + "/")) {
    throw new Error("the S3 endpoint must be an HTTPS origin");
  }
  const prefix = ARTIFACT_S3_PREFIX ? ARTIFACT_S3_PREFIX.replace(/\/+$/, "") + "/" : "";
  if (prefix && !/^(?:[a-zA-Z0-9_-]+\/)+$/.test(prefix)) throw new Error("invalid public artifact S3 prefix");
  for (const artifact of build) {
    try {
      await run("aws", [
        "--cli-read-timeout", String(Math.ceil(TRANSFER_TIMEOUT_MS / 1000)),
        "--endpoint-url", endpoint.origin, "s3api", "put-object",
        "--bucket", ARTIFACT_S3_BUCKET, "--key", prefix + "v" + version + "/" + artifact.file,
        "--body", artifact.path, "--if-none-match", "*",
        "--content-type", "application/octet-stream", "--cache-control", "public, max-age=31536000, immutable",
      ], { timeout: TRANSFER_TIMEOUT_MS });
    } catch (error) {
      // A retry can reuse an existing immutable object if its public bytes match this build.
      const reason = error.code ?? error.signal ?? "error";
      console.log("S3 put did not complete for " + artifact.file + " (" + reason + "). Checking the public object.");
    }
    await verifyPublicArtifact(artifact);
    console.log("Verified anonymous range and SHA-256 for " + artifact.file);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
