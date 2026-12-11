import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { planPublicArtifacts, verifyPublicArtifact } from "./public-artifacts.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "kax-public-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifacts = join(root, "artifacts");
  const site = join(root, "site");
  const manifest = join(root, "original.json");
  const version = "0.2.25";
  const base = "https://downloads.example/kax/v" + version;
  const downloads = { version, platforms: [] };
  const updates = { version, platforms: {} };
  const original = { version, platforms: {} };
  const files = [
    ["windows-x86_64", "Kax-setup.exe", "Kax-setup.exe"],
    ["darwin-aarch64", "Kax.dmg", "Kax.app.tar.gz"],
    ["linux-x86_64", "Kax.AppImage", "Kax.AppImage"],
  ];
  await mkdir(site);
  for (const [id, file, update] of files) {
    const directory = join(artifacts, id, "bundle");
    await mkdir(directory, { recursive: true });
    for (const name of new Set([file, update])) await writeFile(join(directory, name), name);
    downloads.platforms.push({ id, file, url: base + "/" + file });
    const signature = "signed " + id;
    updates.platforms[id] = { signature, url: base + "/" + update };
    original.platforms[id] = { signature, url: "https://private.example/" + update };
  }
  await writeFile(manifest, JSON.stringify(original));
  const writeIndexes = async () => {
    await writeFile(join(site, "downloads.json"), JSON.stringify(downloads));
    await writeFile(join(site, "latest.json"), JSON.stringify(updates));
  };
  await writeIndexes();
  return { artifacts, site, manifest, version, base, files, downloads, updates, writeIndexes };
}

test("selects all four exact build outputs and hashes their bytes", async (t) => {
  const f = await fixture(t);
  const actual = await planPublicArtifacts(f);
  assert.deepEqual(actual.map((asset) => asset.file), [...new Set(f.files.flatMap((row) => row.slice(1)))]);
  for (const { file, digest, size } of actual) {
    assert.equal(digest, createHash("sha256").update(file).digest("hex"));
    assert.equal(size, Buffer.byteLength(file));
  }
});

test("rejects an incomplete build, non-public URL, changed signature, or duplicate output", async (t) => {
  const f = await fixture(t);
  const removed = f.downloads.platforms.pop();
  await f.writeIndexes();
  await assert.rejects(planPublicArtifacts(f), /requires all three platform/);
  f.downloads.platforms.push(removed);

  const url = removed.url;
  removed.url = "https://private.example/installer";
  await f.writeIndexes();
  await assert.rejects(planPublicArtifacts(f), /unexpected public artifact/);
  removed.url = url;

  const update = f.updates.platforms["darwin-aarch64"];
  const signature = update.signature;
  update.signature = "different";
  await f.writeIndexes();
  await assert.rejects(planPublicArtifacts(f), /matching updater signature/);
  update.signature = signature;

  await f.writeIndexes();
  await writeFile(join(f.artifacts, "darwin-aarch64", "Kax.dmg"), "duplicate");
  await assert.rejects(planPublicArtifacts(f), /one build output/);
});

test("rejects an unversioned, malformed, or insecure public base before planning uploads", async (t) => {
  const f = await fixture(t);
  for (const base of ["http://downloads.example/v0.2.25", "https:///downloads.example/v0.2.25",
    "https://downloads.example", "https://downloads.example/v0.2.25?",
    "https://user:password@downloads.example/v0.2.25"]) {
    await assert.rejects(planPublicArtifacts({ ...f, base }), /versioned HTTPS URL/);
  }
});

test("checks anonymous range and bytes without following redirects", async (t) => {
  const bytes = Buffer.from("eightbit");
  const received = [];
  const server = createServer((request, response) => {
    received.push({ range: request.headers.range, auth: request.headers.authorization });
    if (request.url === "/redirect") {
      response.writeHead(302, { Location: "/good" }).end();
    } else if (request.headers.range && request.url !== "/no-range") {
      response.writeHead(206, { "Content-Range": "bytes 0-0/8" }).end(bytes.subarray(0, 1));
    } else if (request.url === "/wrong-hash") {
      response.end("badbytes");
    } else if (request.url === "/larger") {
      response.end("oversized");
    } else {
      response.end(bytes);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const verify = (path) => verifyPublicArtifact({
    url: "http://127.0.0.1:" + server.address().port + path,
    file: "fixture",
    size: bytes.length,
    digest: createHash("sha256").update(bytes).digest("hex"),
  });
  await verify("/good");
  assert.deepEqual(received.splice(0), [
    { range: "bytes=0-0", auth: undefined },
    { range: undefined, auth: undefined },
  ]);
  await assert.rejects(verify("/no-range"), /range check failed/);
  await assert.rejects(verify("/wrong-hash"), /does not match/);
  await assert.rejects(verify("/larger"), /larger/);
  received.length = 0;
  await assert.rejects(verify("/redirect"));
  assert.equal(received.length, 1);
});

test("uses downloadTimeoutMs independently of rangeTimeoutMs for full body verification", async (t) => {
  const bytes = Buffer.from("eightbit");
  let delayMs = 80;
  const server = createServer((request, response) => {
    if (request.headers.range) {
      response.writeHead(206, { "Content-Range": "bytes 0-0/8" }).end(bytes.subarray(0, 1));
      return;
    }
    response.writeHead(200, { "Content-Length": String(bytes.length) });
    response.write(bytes.subarray(0, 4));
    const timer = setTimeout(() => {
      if (!response.destroyed) response.end(bytes.subarray(4));
    }, delayMs);
    request.on("close", () => clearTimeout(timer));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const artifact = {
    url: "http://127.0.0.1:" + server.address().port + "/slow",
    file: "fixture",
    size: bytes.length,
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
  await verifyPublicArtifact(artifact, { rangeTimeoutMs: 40, downloadTimeoutMs: 500 });
  delayMs = 200;
  await assert.rejects(verifyPublicArtifact(artifact, { rangeTimeoutMs: 500, downloadTimeoutMs: 40 }));
});
