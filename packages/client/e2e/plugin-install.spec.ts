/**
 * **A plugin package, from `cadre plugin pack` to an editor a person can open — and back off again.**
 *
 * Everything under the package plan has unit tests of its own: the daemon's installer, its
 * uninstaller, the Store's buttons, the CLI's verbs. This is the only test that runs them *together*,
 * and the pieces it joins are the real ones: the shipped `cadre` binary packs the fixture, the real
 * Rust daemon downloads that archive over its own HTTP stack, unpacks it, validates it and publishes
 * a roster, and the shipped client draws the result, loads the package's own frame document through
 * the frame loader and runs its module.
 *
 * # The two layers, which are the reason this test exists at all
 *
 * A contribution is offerable **iff** its plugin is in the app-wide `installedPlugins` set *and*
 * (unless it is app-level) enabled on the machine — `workbench/pluginScope.ts`. The daemon's install
 * sets only the machine bit; the Store's success path is what records the app layer
 * (`PluginStorePage.addPackage`). A test that asserted "the roster contains `hello-frame`" would
 * therefore pass while the plugin was offered by **no surface in the product**, which is precisely
 * the bug that would ship.
 *
 * So the assertion is not the roster. It is that the **project sidebar gains the editor**, that
 * clicking it opens a frame, and that the frame's own inline module ran — three things that are all
 * false when the app layer is missed. (Falsified by commenting out `setPluginInstalled` in
 * `addPackage`: the sidebar button never appears.)
 *
 * # Why the URL route, and what it does not cover
 *
 * The Store offers two ways in. *Add from file…* is drawn only in Tauri (`canInstallFromFile`: a
 * path names a file on the machine that reads it, and a browser tab has no native picker), and these
 * specs run in a plain Chromium — so driving it would mean stubbing the picker, and the archive would
 * then be read by the same daemon either way. *Add from URL…* needs only an HTTP server, and it
 * exercises strictly more real code: the URL guard (`parseInstallUrl`), the confirmation, the wire's
 * `url` source, and the daemon's own downloader (`crates/cadred/src/http.rs`) rather than a local
 * `fs::read`. {@link ArchiveServer} counts the requests it served, so "the daemon really fetched it"
 * is an assertion rather than an inference.
 *
 * **Not covered here**, deliberately, and each has unit coverage where it lives: `pickPluginArchive`
 * and the Tauri file dialog (`src/tauri/pluginArchive.ts`), the `path` install source
 * (`crates/cadred/src/plugins/install.rs`, `crates/cadre-cli/tests/plugin_packages.rs`), a registry
 * source (refused in this release), and installing onto a machine across a relay.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { openPluginStore } from "./_plugin-menu.js";
import { startDistServer, type DistServer } from "./_dist-server.js";
import {
  control,
  interceptingProxy,
  resolveCadreBinary,
  startDaemon,
  type DaemonControl,
  type InterceptingProxy,
  type RunningDaemon,
} from "../src/test-support/rust-daemon.js";

/**
 * The daemon's own installer fixture: a manifest, one editor frame and an icon, and nothing else.
 * Shared rather than copied so a change to what a package *is* breaks one fixture, not two.
 */
const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..", "..", "..",
  "crates", "cadred", "tests", "fixtures", "plugin-packages", "hello-frame",
);

/** What the fixture's manifest declares, spelled out so a drifted fixture fails here and not later. */
const PLUGIN_ID = "hello-frame";
const PLUGIN_TITLE = "Hello Frame";
const ARCHIVE_NAME = "hello-frame-1.0.0.tgz";

/**
 * What the fixture's frame writes once the host has granted it a port.
 *
 * Its module registers a `message` listener and rewrites `#root` with the type it heard, and the
 * loader awaits every module import before telling the host the document loaded
 * (`plugins/frameLoader.ts`) — so the listener is always in place before `cadre-plugin-bridge.init`
 * is posted, and this string is deterministic rather than a race with the initial text.
 *
 * It is also the strongest thing the frame can say: the initial markup proves only that bytes
 * arrived, whereas this proves the package's own script *ran* and the bridge reached it.
 */
const FRAME_RAN = "Hello Frame heard cadre-plugin-bridge.init.";

/** A `<plugins-root>/<id>/<version>` the daemon will find and refuse. See the second case. */
const BROKEN_DIR = "sprite-tools/0.4.0";

interface ArchiveServer {
  /** The URL the daemon is asked to download. */
  readonly url: string;
  /** How many times the archive was actually served. */
  served(): number;
  close(): Promise<void>;
}

/**
 * Serve one archive over plain HTTP from an ephemeral port.
 *
 * Not the dist server: that one serves the *build* directory, and putting a fixture in there would
 * make a test's scratch file part of the shipped bundle's tree. Plain `http` rather than `https`
 * because the guard both ends carry is `http`/`https` (`PluginInstallSourceUrl`), and a self-signed
 * certificate would be testing the daemon's trust store rather than the installer.
 */
async function startArchiveServer(file: string): Promise<ArchiveServer> {
  const bytes = readFileSync(file);
  let requests = 0;
  const server: Server = createServer((req, res) => {
    if ((req.url ?? "/") !== `/${ARCHIVE_NAME}`) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    requests += 1;
    res.writeHead(200, { "Content-Type": "application/gzip", "Content-Length": String(bytes.length) });
    res.end(bytes);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/${ARCHIVE_NAME}`,
    served: () => requests,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

let dist: DistServer;
let archive: ArchiveServer;
/** The digest `cadre plugin pack` printed, which an install by URL records. */
let packedSha256: string;
let daemon: RunningDaemon | undefined;
let ctl: DaemonControl | undefined;
let proxy: InterceptingProxy | undefined;
const scratch: string[] = [];
let requests = 0;

/**
 * Shares one daemon, one archive server and one on-disk plugins root across its cases, and the
 * second case reads a directory the first one's install created. Serial or it passes alone.
 */
test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  dist = await startDistServer();
  const out = mkdtempSync(join(tmpdir(), "cadre-plugin-pack-"));
  scratch.push(out);
  const file = join(out, ARCHIVE_NAME);
  /*
    **Packed by the shipped verb, not by a tar library in this file.**

    `cadre plugin pack` validates the directory through the daemon's own `read_manifest` and
    `validate_package` and writes the tarball the daemon's `unpack_archive` reads back. Building the
    archive here with `tar-stream` would test this file's idea of a package against the daemon's, and
    the one question worth asking — whether what `pack` writes is what the installer accepts — would
    have no test at all.

    The same binary the daemon runs from (`resolveCadreBinary`, built once by the global setup); a
    second build would be minutes and could disagree with it.
  */
  const printed = execFileSync(resolveCadreBinary(), ["plugin", "pack", FIXTURE, "--out", file], {
    encoding: "utf8",
    timeout: 60_000,
  });
  expect(printed, printed).toContain(`packed ${file}`);
  const digest = /^sha256 ([0-9a-f]{64})$/m.exec(printed);
  expect(digest, `\`plugin pack\` printed no sha256:\n${printed}`).not.toBeNull();
  packedSha256 = digest![1]!;
  // The digest it printed is the digest of the bytes it wrote -- the number a registry entry pins,
  // and the one the daemon records below, so the two ends of the chain are compared rather than
  // assumed equal.
  expect(createHash("sha256").update(readFileSync(file)).digest("hex")).toBe(packedSha256);
  archive = await startArchiveServer(file);
});

test.afterAll(async () => {
  await proxy?.close();
  proxy = undefined;
  ctl?.close();
  ctl = undefined;
  await daemon?.stop();
  daemon = undefined;
  await archive?.close();
  await dist.close();
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
});

/** The state directory this run's daemon owns, so a test can plant files in its plugins root. */
let stateDir: string;

/**
 * A daemon and a project on disk.
 *
 * A project rather than a chat: the fixture's editor declares `scope.min: "project"`, so the
 * project sidebar is an honest entry point for it and nothing has to script an agent to reach one.
 *
 * Called once. The second case reads the plugins root this one created, and a fresh daemon would
 * have a fresh (empty) one — which is what `serial` above is for.
 */
async function startOnce(): Promise<void> {
  if (daemon !== undefined) return;
  const cwd = mkdtempSync(join(tmpdir(), "cadre-plugin-install-workspace-"));
  stateDir = mkdtempSync(join(tmpdir(), "cadre-plugin-install-state-"));
  scratch.push(cwd, stateDir);

  daemon = await startDaemon({
    stateDir,
    fake: { keepOpen: true },
    // The archive is on this box. A proxy exported into the developer's shell would otherwise be
    // refused by `refuse_proxied` before a single byte was fetched, and the failure would read as a
    // broken installer.
    env: { NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
  });
  ctl = await control(daemon.url);
  ctl.send({ type: "project.add", machineId: "local", path: cwd, requestId: "install-project" });
  await expect.poll(() => ctl!.events().some((event) => event.type === "project.lifecycle")).toBe(true);
}

/** Point one page at the running daemon and wait for the app to be up. Each case gets a fresh page. */
async function boot(page: Page): Promise<void> {
  test.setTimeout(300_000);
  await startOnce();

  proxy ??= await interceptingProxy(daemon!.url);
  const settings = {
    // Through the harness's proxy, which stands in for the desktop host that would hand a real
    // webview the loopback token (#746): this page is plain Chromium and has no host to ask.
    daemonUrl: proxy.url,
    userId: "plugin-install-user",
    name: "Plugin Install User",
    themeId: "quiet-editorial",
    themeMode: "light",
    servers: [],
    pinnedWorkspaces: [],
  };
  await page.addInitScript(
    ([key, value]) => window.localStorage.setItem(key as string, value as string),
    ["cadre.settings", JSON.stringify(settings)] as const,
  );
  await page.goto(`${dist.origin}/index.html`);
  await expect(page.getByRole("region", { name: "chats" })).toBeVisible({ timeout: 30_000 });
}

/**
 * Put the Plugin Store page on screen and answer with the page it draws on. The Store is the one
 * entry point for plugins now: its cards carry each editor's *Open*, and there is no sidebar.
 */
async function openStore(page: Page): Promise<Locator> {
  await openPluginStore(page);
  // The page's own heading, in its banner: the Store's dialog also carries a screen-reader-only
  // title of the same name (`WorkspaceDialogHost`), so an unscoped query matches two.
  await expect(
    page.getByRole("banner").getByRole("heading", { name: "Plugin Store", level: 2 }),
  ).toBeVisible({ timeout: 15_000 });
  return page.locator("body");
}

/** One `machine.plugins.read`, correlated: a broadcast carries the same type and must not answer it. */
async function readRoster(): Promise<{ plugins: Record<string, unknown>[]; broken: { directory: string; reason: string }[] }> {
  const requestId = `roster-${++requests}`;
  const before = ctl!.events().length;
  ctl!.send({ type: "machine.plugins.read", machineId: "local", requestId });
  await expect
    .poll(() => ctl!.events().slice(before).some((event) => event.type === "machine.plugins.result" && event.requestId === requestId), { timeout: 30_000 })
    .toBe(true);
  const answer = ctl!.events().slice(before).find((event) => event.type === "machine.plugins.result" && event.requestId === requestId)!;
  return {
    plugins: (answer.plugins ?? []) as Record<string, unknown>[],
    broken: (answer.broken ?? []) as { directory: string; reason: string }[],
  };
}

test("a packed archive installs from a URL, offers its editor, and deletes again", async ({ page }) => {
  await boot(page);
  const open = page.getByRole("button", { name: `Open ${PLUGIN_TITLE}`, exact: true });
  const store = await openStore(page);

  // Nothing offers it yet, on either layer.
  await expect(open).toHaveCount(0);

  await store.getByRole("button", { name: "Add a plugin package from a URL" }).click();
  await store.getByRole("textbox", { name: "Package URL" }).fill(archive.url);
  await store.getByRole("button", { name: "Add", exact: true }).click();

  // The confirmation, which every add goes through. Its permission sentence has a scenario spec of
  // its own; what matters here is that the source it names is the one that was typed.
  // Filtered: the Store is a dialog too (owner, 2026-10-28), so the confirmation is one of two.
  const confirm = page.getByRole("dialog").filter({ hasText: "Add this plugin package?" });
  await expect(confirm.getByText("Add this plugin package?")).toBeVisible();
  await expect(confirm.getByText(archive.url, { exact: true })).toBeVisible();
  await confirm.getByRole("button", { name: "Add", exact: true }).click();

  /*
    **The assertion the whole file is for.** A card's Open is drawn only when
    `contributionOffered` says so -- both layers. A daemon-side install alone leaves this button
    absent.
  */
  await expect(open).toBeVisible({ timeout: 120_000 });
  await expect(open).toBeEnabled();

  // What the daemon believes, asked of the daemon rather than read back out of the page: the package
  // came from the URL, and the bytes it recorded are the bytes `plugin pack` wrote.
  const installed = (await readRoster()).plugins.find(
    (plugin) => (plugin.manifest as { id?: string }).id === PLUGIN_ID,
  );
  expect(installed, "the daemon does not report the installed package").toBeDefined();
  expect(installed!.installed).toMatchObject({ source: "url", url: archive.url, sha256: packedSha256, version: "1.0.0" });
  expect(installed!.enabled).toBe(true);
  // And it was downloaded, over HTTP, from the server this test started -- not read off disk.
  expect(archive.served()).toBeGreaterThan(0);

  // Opening it: the package's frame document, streamed off the machine and run by the loader.
  await open.click();
  const frame = page.locator(`[data-cadre-plugin-pane] iframe[title="${PLUGIN_TITLE}"]`);
  await expect(frame).toHaveAttribute("data-cadre-plugin-document", "loaded", { timeout: 60_000 });
  // The manifest declares no permissions, so the frame gets the bare sandbox.
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  // The frame's own module ran and the bridge reached it. Not "the iframe exists".
  await expect(frame.contentFrame().locator("#root")).toHaveText(FRAME_RAN, { timeout: 30_000 });

  // Delete package: the files go, and with them the only thing that could offer the editor.
  await openStore(page);
  await store.getByRole("button", { name: `Delete ${PLUGIN_TITLE}'s package from this machine` }).click();
  const removal = page.getByRole("dialog").filter({ hasText: "Delete from this machine" });
  await expect(removal.getByText("Delete from this machine")).toBeVisible();
  await removal.getByRole("button", { name: "Delete", exact: true }).click();
  // Radix aria-hides the page behind an open dialog, so the closure is asserted before anything
  // else is looked for -- otherwise "no such button" reads as the Store having broken.
  await expect(removal).toHaveCount(0);

  // The catalogue, not the whole page: the editor tab opened above still carries the title.
  await expect(page.getByRole("list", { name: "Plugin Store", exact: true }).getByText(PLUGIN_TITLE, { exact: true })).toHaveCount(0);
  await expect(open).toHaveCount(0);
  await expect.poll(async () => (await readRoster()).plugins.map((plugin) => (plugin.manifest as { id?: string }).id)).not.toContain(PLUGIN_ID);
});

test("a package the daemon cannot read is listed by its root-relative directory, and Delete removes it", async ({ page }) => {
  await boot(page);
  /*
    A directory with a `manifest.json` nothing can parse. The manifest has to *exist*: a version
    directory without one is a half-unpacked scratch tree, which the roster deliberately says nothing
    about (`packages.rs::unrecorded_package_dirs`), so an absent file would prove only that.
  */
  const planted = join(stateDir, "plugins", ...BROKEN_DIR.split("/"));
  mkdirSync(planted, { recursive: true });
  writeFileSync(join(planted, "manifest.json"), "{ this is not a manifest");

  // The Store reads the roster on mount, so opening it is the reader's own way to a fresh answer.
  const store = await openStore(page);
  await expect(store.getByText("Not loaded")).toBeVisible({ timeout: 30_000 });

  /*
    **Root-relative, and this is the assertion that keeps it so.** The roster reaches every caller a
    machine has, including a read-only collaborator over a relay, and this field used to carry the
    daemon's absolute package path -- which spells out the owner's user name and the shape of their
    state directory. Exact equality is the check: a drive letter, a leading separator or an absolute
    path all fail it.
  */
  const row = store.getByRole("listitem").filter({ hasText: BROKEN_DIR });
  await expect(row).toHaveCount(1);
  const shown = (await row.locator("code").first().textContent())?.trim();
  expect(shown).toBe(BROKEN_DIR);
  // And the same field as the daemon sent it, since the page could have trimmed a path it was given.
  const { broken } = await readRoster();
  const entry = broken.find((candidate) => candidate.directory.includes("sprite-tools"));
  expect(entry, `the daemon reported no broken entry: ${JSON.stringify(broken)}`).toBeDefined();
  expect(entry!.directory).toBe(BROKEN_DIR);
  // Nothing anywhere in the roster's account of this machine names a path the daemon chose.
  expect(JSON.stringify(broken)).not.toContain(stateDir.replace(/\\/g, "\\\\"));

  // And it is removable by that same directory, which is the point of reporting it in this shape.
  await row.getByRole("button", { name: `Delete the package directory ${BROKEN_DIR} from this machine` }).click();
  const removal = page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Delete", exact: true }) });
  await removal.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(removal).toHaveCount(0);
  await expect(store.getByRole("listitem").filter({ hasText: BROKEN_DIR })).toHaveCount(0);
  await expect.poll(() => existsSync(planted), { timeout: 30_000 }).toBe(false);
});
