import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_DOC, createLocalConfigStore, type ConfigStore } from "./configStore.js";
import { MAX_REMEMBERED_SECTIONS } from "../components/summary/summaryModel.js";
import { emptyContext } from "./context.js";
import { folderKey, projectName } from "./localProjects.js";
import {
  adoptConfig,
  adoptCredentials,
  configWritesSettled,
  createSessionStore,
  flushConfigWritesForTests,
  forgetLocalSettings,
  persistSettingsNow,
  resetConfigLocationForTests,
  resetCredentialLocationForTests,
  resolveSettings,
  bootWritesSettings,
  settingsFromDocument,
} from "./store.js";

/** A config store standing in for `~/.cadre/gui/`, with the writes observable. */
function machineStore(seed?: Record<string, string>) {
  const documents = new Map<string, string>(Object.entries(seed ?? {}));
  const writes: { name: string; body: string }[] = [];
  const store: ConfigStore = {
    external: true,
    async read(name) {
      return documents.get(name);
    },
    async write(name, body) {
      writes.push({ name, body });
      documents.set(name, body);
    },
    async list() {
      return [];
    },
    async remove(name) {
      documents.delete(name);
    },
    async importLegacyThemes() { return 0; },
  };
  return { store, documents, writes };
}

function settingsIn(documents: Map<string, string>) {
  return JSON.parse(documents.get(SETTINGS_DOC) ?? "{}") as Record<string, unknown>;
}

describe("resolveSettings", () => {
  beforeEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });
  afterEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });

  it("reads the machine's document when there is one", async () => {
    const { store } = machineStore({ [SETTINGS_DOC]: JSON.stringify({ themeId: "warm-refined" }) });
    const resolved = await resolveSettings(store);
    expect(resolved.external).toBe(true);
    expect(resolved.settings.themeId).toBe("warm-refined");
  });

  it("persists the full core-set upgrade to the desktop config exactly once", async () => {
    const { store, documents } = machineStore({ [SETTINGS_DOC]: JSON.stringify({
      installedPlugins: ["cadre.core", "cadre.git-panel", "cadre.claude"],
      corePluginDefaultVersion: 1,
      gitPanelDefaultVersion: 1,
      localKeptBefore: "2026-10-01T00:00:00.000Z",
    }) });
    const resolved = await resolveSettings(store);
    expect(resolved.persist).toBe(true);
    const session = createSessionStore({ settings: adoptConfig(resolved, store) });
    persistSettingsNow(session);
    await flushConfigWritesForTests();
    expect(settingsIn(documents).corePluginDefaultVersion).toBe(2);
    expect(settingsIn(documents).installedPlugins).toEqual([
      "cadre.core", "cadre.git-panel", "cadre.claude", "cadre.github", "cadre.codex", "cadre.gemini",
    ]);
    expect((await resolveSettings(store)).persist).toBeUndefined();
  });

  it("falls back to localStorage when the machine holds no document yet", async () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ themeId: "warm-refined" }));
    const { store, writes } = machineStore();
    const resolved = await resolveSettings(store);
    expect(resolved.external).toBe(true);
    expect(resolved.settings.themeId).toBe("warm-refined");
    // And writes nothing itself: `persistSettingsNow` does the first external write, after
    // `adoptCredentials`, so `servers` is redacted by then. See the note on `resolveSettings`.
    expect(writes).toEqual([]);
  });

  /**
   * Absent licenses the migration; **empty does not**. A machine that has written config before must
   * never have a stale webview blob adopted over the top of it.
   */
  it("does not adopt the localStorage copy over a document that exists and is empty", async () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ themeId: "warm-refined" }));
    // The empty string, not `"{}"`: that is the value a truthiness check would get wrong, and the
    // whole reason `read` promises `undefined` for absent rather than reusing falsiness.
    const { store } = machineStore({ [SETTINGS_DOC]: "" });
    const resolved = await resolveSettings(store);
    expect(resolved.settings.themeId).toBe("alaya-lab"); // the default, not the stale copy
  });

  /**
   * A packaged window has the bridge but the read can still fail. Throwing would refuse to start over
   * a theme preference; trusting the machine anyway would discard the only copy there is.
   */
  it("stays on localStorage when the machine read fails, and reports why", async () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ themeId: "warm-refined" }));
    const store: ConfigStore = {
      ...createLocalConfigStore(),
      external: true,
      async read() {
        throw new Error("no such file");
      },
    };
    const resolved = await resolveSettings(store);
    expect(resolved.external).toBe(false);
    expect(resolved.problem).toContain("no such file");
    expect(resolved.settings.themeId).toBe("warm-refined");
  });

  it("applies every legacy upgrade to a document, not only to localStorage", async () => {
    // The oldest shape: one identity under `relayUser`, and the ungrouped `activeProjectKey`.
    const { store } = machineStore({
      [SETTINGS_DOC]: JSON.stringify({
        relayUser: {
          relayUrl: "http://relay.test",
          userId: "u-1",
          publicKey: "pk",
          secretKey: "sk",
          displayName: "Yihao",
        },
        activeProjectKey: "cwd:d:/repo",
      }),
    });
    const resolved = await resolveSettings(store);
    expect(resolved.settings.servers.map((server) => server.serverId)).toEqual(["http://relay.test#u-1"]);
    expect(resolved.settings.selectionMemory.projects).toEqual({ "local\n": "cwd:d:/repo" });
  });
});

describe("writing settings to the machine", () => {
  beforeEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });
  afterEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });

  it("sends changes to the config store instead of localStorage once adopted", async () => {
    const { store, documents } = machineStore();
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ settings });

    session.getState().setThemeId("warm-refined");
    await flushConfigWritesForTests();

    expect(settingsIn(documents).themeId).toBe("warm-refined");
    // Not a second copy in the webview profile, which is the whole point of the move.
    expect(localStorage.getItem("cadre.settings")).toBeNull();
  });

  /**
   * A whole-document write started twice can land in either order, and out of order the *older* blob
   * is the one left on disk. Serialised, the last write is the last intent.
   */
  it("serialises writes, so the last change is the one on disk", async () => {
    const order: string[] = [];
    let release: (() => void) | undefined;
    const first = new Promise<void>((resolve) => { release = resolve; });
    const store: ConfigStore = {
      external: true,
      async read() { return undefined; },
      async write(_name, body) {
        const themeId = (JSON.parse(body) as { themeId: string }).themeId;
        if (order.length === 0) await first; // hold the first write open
        order.push(themeId);
      },
      async list() { return []; },
      async remove() {},
      async importLegacyThemes() { return 0; },
    };
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ settings });

    session.getState().setThemeId("first");
    session.getState().setThemeId("second");
    release?.();
    await flushConfigWritesForTests();

    expect(order).toEqual(["first", "second"]);
  });

  it("collapses changes queued behind an in-flight write, keeping only the newest", async () => {
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    let releaseSecond: (() => void) | undefined;
    const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const second = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const store: ConfigStore = {
      external: true,
      async read() { return undefined; },
      async write(_name, body) {
        const themeId = (JSON.parse(body) as { themeId: string }).themeId;
        // Both writes are held, so the settlement promise can be observed *while* the coalesced
        // follow-up is still in flight. Holding only the first would let the follow-up finish before
        // the assertions ran, and an implementation that settled after the first write - the exact
        // regression `configWritesSettled` must not permit - would still have passed.
        if (order.length === 0) await first;
        else if (order.length === 1) await second;
        order.push(themeId);
      },
      async list() { return []; },
      async remove() {},
      async importLegacyThemes() { return 0; },
    };
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ settings });

    session.getState().setThemeId("held");
    // Three more while the first is still open. The document is rewritten whole, so an intermediate
    // body has no value once a newer one exists - and the draft composer persists per keystroke, so
    // chaining one write per change is what made typing cost one IPC round trip per character.
    session.getState().setThemeId("a");
    session.getState().setThemeId("b");
    session.getState().setThemeId("c");

    let settled = false;
    const flushed = flushConfigWritesForTests().then(() => { settled = true; });
    releaseFirst?.();
    await new Promise((resolve) => { setTimeout(resolve, 0); });

    // "b" was dropped, and settlement has NOT been reported while "c" is still on its way.
    expect(order).toEqual(["held"]);
    expect(settled).toBe(false);

    releaseSecond?.();
    await flushed;

    expect(settled).toBe(true);
    expect(order).toEqual(["held", "c"]);
    // The drain has to leave the newest body on disk, not merely stop writing.
    expect(session.getState().themeId).toBe("c");
  });

  /**
   * The reset seam cannot cancel a write already awaiting its store, so what matters is what the
   * stale drain does on its way out: `drainingConfig` is shared, and clearing it while a *newer*
   * drain is still running hands the next save the right to start a second drain beside it. Two
   * concurrent drains interleave writes to one document and, because each reassigns
   * `pendingConfigWrite`, let settlement be reported while a write is still in flight.
   *
   * Both drains have to be *parked at once* for that to be observable, which is the part the first
   * version of this test missed: a new store whose write resolves immediately is never running when
   * the old drain finishes, so the bug had no window and the test passed against the defect.
   */
  it("does not let a drain retired by a reset start a second drain beside the live one", async () => {
    let releaseOld: (() => void) | undefined;
    const oldHeld = new Promise<void>((resolve) => { releaseOld = resolve; });
    const oldStore: ConfigStore = {
      external: true,
      async read() { return undefined; },
      async write() { await oldHeld; },
      async list() { return []; },
      async remove() {},
      async importLegacyThemes() { return 0; },
    };
    const oldSession = createSessionStore({ settings: adoptConfig(await resolveSettings(oldStore), oldStore) });
    oldSession.getState().setThemeId("doomed");

    // The location goes away while that write is still parked.
    resetConfigLocationForTests();

    let inFlight = 0;
    let peak = 0;
    const releases: (() => void)[] = [];
    const fresh: ConfigStore = {
      external: true,
      async read() { return undefined; },
      async write() {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise<void>((resolve) => { releases.push(resolve); });
        inFlight -= 1;
      },
      async list() { return []; },
      async remove() {},
      async importLegacyThemes() { return 0; },
    };
    const newSession = createSessionStore({ settings: adoptConfig(await resolveSettings(fresh), fresh) });
    newSession.getState().setThemeId("current");
    // Let the new drain reach its await, so it is genuinely running.
    await new Promise((resolve) => { setTimeout(resolve, 0); });

    // The retired drain finishes here, while the new one is still parked.
    releaseOld?.();
    await new Promise((resolve) => { setTimeout(resolve, 0); });

    // A save now must be queued behind the live drain, not handed a drain of its own.
    newSession.getState().setThemeId("later");
    await new Promise((resolve) => { setTimeout(resolve, 0); });

    expect(peak).toBe(1);

    // Drain whatever is parked so the suite does not leave a dangling promise.
    while (releases.length > 0) releases.shift()?.();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    while (releases.length > 0) releases.shift()?.();
    await flushConfigWritesForTests();
  });

  it("keeps the app running when a write fails, and says so", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const store: ConfigStore = {
      external: true,
      async read() { return undefined; },
      async write() { throw new Error("disk full"); },
      async list() { return []; },
      async remove() {},
      async importLegacyThemes() { return 0; },
    };
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ settings });

    session.getState().setThemeId("warm-refined");
    await flushConfigWritesForTests();

    expect(session.getState().themeId).toBe("warm-refined");
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  /** #750: the launch fallback to this window's own copy used to be a console warning only. */
  it("says so when the machine settings store could not be opened at launch", async () => {
    const { resetWorkbenchProblems, workbenchProblems } = await import("../workbench/problems.js");
    const { CONFIG_STORE_UNAVAILABLE } = await import("./store.js");
    resetWorkbenchProblems();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const store: ConfigStore = {
      external: true,
      async read() { throw new Error("cadre config read exited with 2"); },
      async write() {},
      async list() { return []; },
      async remove() {},
      async importLegacyThemes() { return 0; },
    };
    adoptConfig(await resolveSettings(store), store);
    const problem = workbenchProblems().find((held) => held.id === CONFIG_STORE_UNAVAILABLE);
    expect(problem, JSON.stringify(workbenchProblems())).toBeDefined();
    warn.mockRestore();
    error.mockRestore();
    resetWorkbenchProblems();
  });

  /** #750 row 1: said on screen, not only logged, and taken down by the next write that lands. */
  it("raises a card for a failed settings write and clears it once a write lands", async () => {
    const { resetWorkbenchProblems, workbenchProblems } = await import("../workbench/problems.js");
    const { SETTINGS_WRITE_FAILED } = await import("./store.js");
    resetWorkbenchProblems();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let failing = true;
    const store: ConfigStore = {
      external: true,
      async read() { return undefined; },
      async write() { if (failing) throw new Error("disk full"); },
      async list() { return []; },
      async remove() {},
      async importLegacyThemes() { return 0; },
    };
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ settings });

    session.getState().setThemeId("warm-refined");
    await flushConfigWritesForTests();
    const problem = workbenchProblems().find((held) => held.id === SETTINGS_WRITE_FAILED);
    expect(problem?.detail).toContain("disk full");

    failing = false;
    session.getState().setThemeId("cool-refined");
    await flushConfigWritesForTests();
    expect(workbenchProblems().find((held) => held.id === SETTINGS_WRITE_FAILED)).toBeUndefined();
    error.mockRestore();
    resetWorkbenchProblems();
  });

  /**
   * The migration's ordering, end to end: once the machine holds the accounts, the config document
   * must not carry them - they are the device secret key and the `usk`, and they belong in
   * `~/.cadre/accounts`.
   *
   * The redaction is `credentialsAreExternal`, a *second* module flag, so this also pins the order
   * `main.tsx` adopts the two in: credentials first, config second. The other way round leaves a
   * window where writes route to the machine while redaction is still off.
   */
  it("does not write servers into the config document once the machine holds the accounts", async () => {
    const server = {
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk-secret",
      displayName: "Yihao",
      usk: "usk-secret",
    };
    localStorage.setItem("cadre.settings", JSON.stringify({ servers: [server] }));
    const { store, documents } = machineStore();
    const credentials = { external: true, async load() { return []; }, async upsert() {}, async signOut() {} };
    // Exactly the order `main.tsx` evaluates them in.
    const servers = adoptCredentials({ servers: [server], external: true });
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ servers, settings, credentials });

    persistSettingsNow(session);
    await flushConfigWritesForTests();

    const written = JSON.stringify(settingsIn(documents));
    expect(written).not.toContain("sk-secret");
    expect(written).not.toContain("usk-secret");
    expect(settingsIn(documents).servers).toEqual([]);
  });

  /**
   * The other side of that trade, said out loud rather than discovered.
   *
   * When the machine credential store could **not** be read - a missing sidecar, a broken install -
   * the accounts are still in the settings blob, and that blob is what moves to the config document.
   * Redacting them there would destroy the only copy and sign the user out, so they are written. The
   * exposure is not new and is not worse: they were in `localStorage`, which is XSS-reachable from
   * the page; `~/.cadre/gui/settings.json` is `0o600` where the OS has modes. `credentials.ts`
   * records the same "no encryption at rest" caveat for `~/.cadre` generally.
   */
  it("keeps servers in the document when the machine could not hold the accounts", async () => {
    const server = {
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk-secret",
      displayName: "Yihao",
    };
    const { store, documents } = machineStore();
    // `external: false` is what `resolveCredentials` returns when the machine store did not answer.
    const servers = adoptCredentials({ servers: [server], external: false });
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ servers, settings });

    persistSettingsNow(session);
    await flushConfigWritesForTests();

    expect(settingsIn(documents).servers).toHaveLength(1);
  });

  it("clears the localStorage copy only after the machine has one", async () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ themeId: "warm-refined" }));
    const { store, documents } = machineStore();
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ settings });

    persistSettingsNow(session);
    await flushConfigWritesForTests();
    expect(settingsIn(documents).themeId).toBe("warm-refined");

    forgetLocalSettings();
    expect(localStorage.getItem("cadre.settings")).toBeNull();
  });
});

/**
 * The two data-loss paths an independent review found, and the smallest sequences that show them.
 */
describe("the migration's failure modes", () => {
  beforeEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });
  afterEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });

  /**
   * `saveSettings` is synchronous and only *queues* the write, so clearing the `localStorage` copy on
   * the next line meant a rejected `invoke` left **no** copy anywhere. The clearing has to wait for
   * the write, and hear whether it landed.
   */
  it("reports a failed write, so the local copy is not cleared over nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    localStorage.setItem("cadre.settings", JSON.stringify({ themeId: "warm-refined" }));
    const store: ConfigStore = {
      external: true,
      async read() { return undefined; },
      async write() { throw new Error("read-only filesystem"); },
      async list() { return []; },
      async remove() {},
      async importLegacyThemes() { return 0; },
    };
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ settings });

    persistSettingsNow(session);
    expect(await configWritesSettled()).toBe(false);
    // So boot does not clear, and the only copy survives for the next launch to find.
    expect(localStorage.getItem("cadre.settings")).not.toBeNull();

    error.mockRestore();
  });

  it("confirms a landed write, which is what licenses the clearing", async () => {
    const { store } = machineStore();
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ settings });

    persistSettingsNow(session);
    expect(await configWritesSettled()).toBe(true);
  });

  /**
   * A launch that is *not* migrating must not write at all. It used to rewrite the whole document
   * from the snapshot it had just read, which turns two open windows from ordinary
   * last-writer-wins into "whichever started later silently reverts the other" - with no user change
   * involved.
   */
  it("does not rewrite the document on a launch that read one", async () => {
    const { store, writes } = machineStore({ [SETTINGS_DOC]: JSON.stringify({ themeId: "warm-refined" }) });
    const resolved = await resolveSettings(store);
    expect(resolved.migrated).toBe(false);

    // What `main.tsx` does with that answer.
    const session = createSessionStore({ settings: adoptConfig(resolved, store) });
    if (resolved.migrated) persistSettingsNow(session);
    await flushConfigWritesForTests();

    expect(writes).toEqual([]);
  });

  it("does write on the launch that has something to migrate", async () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ themeId: "warm-refined" }));
    const { store, writes } = machineStore();
    const resolved = await resolveSettings(store);
    expect(resolved.migrated).toBe(true);

    const session = createSessionStore({ settings: adoptConfig(resolved, store) });
    if (resolved.migrated) persistSettingsNow(session);
    await flushConfigWritesForTests();

    expect(writes).toHaveLength(1);
  });

  /**
   * The credential-stranding case. Credentials on `localStorage` because the sidecar is missing,
   * config on the machine because the direct IPC works: the accounts move into the config document,
   * `localStorage` is cleared, and the *next* launch has to find them again. It does, because the
   * migration source is now the settings this launch actually resolved rather than `localStorage`.
   */
  it("hands the credential migration the servers from wherever the settings came from", async () => {
    const server = {
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk-secret",
      displayName: "Yihao",
    };
    // The state the previous launch left: accounts in the document, nothing in localStorage.
    const { store } = machineStore({ [SETTINGS_DOC]: JSON.stringify({ servers: [server] }) });

    const resolved = await resolveSettings(store);

    // This is what `main.tsx` now passes to `resolveCredentials`, instead of `readPersistedServers()`.
    expect(resolved.settings.servers.map((candidate) => candidate.serverId)).toEqual([server.serverId]);
    expect(localStorage.getItem("cadre.settings")).toBeNull();
  });
});

/**
 * The 1M-context switch's preference: a `~/.cadre/gui` document like every other GUI setting, and
 * **not** a new `localStorage` key.
 *
 * It is only ever the *default a new chat starts from* - a live session's switch reads the model the
 * daemon reports - so what is persisted is one boolean and never a per-model claim. That is what
 * keeps it safe across a change of model: an "on" that means nothing on a 200K model produces no
 * suffix, because the id to send is derived from the machine's advertisement rather than from this.
 */
describe("the 1M-context preference", () => {
  beforeEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });
  afterEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });

  /** Enabled by default: 1M is what somebody who has never touched the switch gets. */
  it("starts on when nothing has been stored", () => {
    expect(settingsFromDocument(undefined).longContext).toBe(true);
    expect(createSessionStore().getState().longContext).toBe(true);
  });

  it("keeps the choice in the machine's config document", async () => {
    const { store, documents } = machineStore();
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ settings });

    session.getState().setLongContext(false);
    await flushConfigWritesForTests();

    expect(settingsIn(documents).longContext).toBe(false);
    expect(localStorage.getItem("cadre.settings")).toBeNull();
    // ...and the next launch reads it back rather than starting on again.
    expect(createSessionStore({ settings: settingsFromDocument(documents.get(SETTINGS_DOC)) })
      .getState().longContext).toBe(false);
  });

  /**
   * The document is hand-editable and older launches wrote versions that never heard of this key, so
   * anything that is not a boolean is the default rather than a truthy object.
   */
  it("reads a hand-edited value as the default", () => {
    expect(settingsFromDocument(JSON.stringify({ longContext: "yes" })).longContext).toBe(true);
  });
});

/**
 * The transcript's machinery filter (`SessionState.logLevel`), persisted like the theme.
 *
 * It describes how this person reads a transcript rather than anything about one session, so it
 * belongs in the machine's config document and has to survive a relaunch — a filter that reset per
 * session would be re-chosen constantly.
 */
describe("the transcript log level", () => {
  beforeEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });

  afterEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });

  it("starts at info, which withholds the machinery and keeps the conversation", () => {
    expect(settingsFromDocument(undefined).logLevel).toBe("info");
    expect(createSessionStore().getState().logLevel).toBe("info");
  });

  it("keeps the choice in the machine's config document", async () => {
    const { store, documents } = machineStore();
    const session = createSessionStore({ settings: adoptConfig(await resolveSettings(store), store) });

    session.getState().setLogLevel("debug");
    await flushConfigWritesForTests();

    expect(settingsIn(documents).logLevel).toBe("debug");
    expect(localStorage.getItem("cadre.settings")).toBeNull();
    expect(createSessionStore({ settings: settingsFromDocument(documents.get(SETTINGS_DOC)) })
      .getState().logLevel).toBe("debug");
  });

  /**
   * **The guard that matters most on this setting.** `rank()` answers -1 for a string it does not
   * know, which compares as *more severe than error* — so a hand-edited `"verbose"` reaching the
   * comparison would hide every machinery row in every transcript with nothing on screen to explain
   * it. Anything outside the ladder falls back to the default alone.
   */
  it("reads a value outside the ladder as the default", () => {
    for (const bad of ["verbose", "WARN", "", 3, null]) {
      expect(settingsFromDocument(JSON.stringify({ logLevel: bad })).logLevel).toBe("info");
    }
    // A document from a build that never heard of the key is the same case.
    expect(settingsFromDocument(JSON.stringify({ themeId: "quiet-editorial" })).logLevel).toBe("info");
  });

  it("reads back every level the ladder does have", () => {
    for (const level of ["error", "warn", "info", "debug", "trace"]) {
      expect(settingsFromDocument(JSON.stringify({ logLevel: level })).logLevel).toBe(level);
    }
  });
});

describe("settingsFromDocument", () => {
  it("reads an absent document as the defaults rather than throwing", () => {
    expect(settingsFromDocument(undefined).themeId).toBe("alaya-lab");
  });

  it("reads a corrupt document as the defaults rather than throwing", () => {
    expect(settingsFromDocument("{not valid json").themeId).toBe("alaya-lab");
  });
});

/**
 * #944's migration rule: a fresh install lists no inferred folder, and an install whose settings
 * predate #944 keeps the folder of every conversation it already had -- including the ones the
 * daemon only reports after its first list, as it hydrates older transcripts in the background.
 */
describe("the local workspace's kept folders", () => {
  beforeEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
  });
  afterEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    vi.useRealTimers();
  });

  const OLD = "2026-09-01T09:00:00.000Z";
  function mirrored(sessionId: string, cwd: string, modifiedAt: string, repoRoot?: string) {
    return {
      sessionId, machineId: "local", vendor: "claude" as const, cwd, name: "", status: "running" as const,
      startedAt: modifiedAt, modifiedAt, lastSeq: -1, state: "dead" as const,
      ...(repoRoot === undefined ? {} : { repoRoot }),
    };
  }

  it("starts a fresh install with none kept and no upgrade moment, which infers no project", () => {
    expect(settingsFromDocument(undefined).localKeptFolders).toEqual([]);
    expect(settingsFromDocument(undefined).localKeptBefore).toBeUndefined();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.list.result", sessions: [mirrored("a", "C:/work/api", OLD)] });
    expect(store.getState().localKeptFolders).toEqual([]);
  });

  it("dates the upgrade on the first read of a document written before #944, and writes it back once", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-25T12:00:00.000Z"), toFake: ["Date"] });
    const { store, documents } = machineStore({ [SETTINGS_DOC]: JSON.stringify({ themeId: "quiet-editorial" }) });
    const resolved = await resolveSettings(store);
    expect(resolved.settings.localKeptBefore).toBe("2026-09-25T12:00:00.000Z");
    expect(resolved.persist).toBe(true);

    // Once written, the next launch reads the same moment and has nothing to write.
    documents.set(SETTINGS_DOC, JSON.stringify({ ...JSON.parse(documents.get(SETTINGS_DOC)!), localKeptFolders: [], localKeptBefore: resolved.settings.localKeptBefore }));
    vi.setSystemTime(new Date("2026-09-30T12:00:00.000Z"));
    const again = await resolveSettings(store);
    expect(again.settings.localKeptBefore).toBe("2026-09-25T12:00:00.000Z");
    expect(again.persist).toBeUndefined();
  });

  it("writes the upgrade moment back to a browser's copy too, once", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ themeId: "quiet-editorial" }));
    const before = createSessionStore().getState().localKeptBefore;
    expect(before).toBeDefined();
    expect(JSON.parse(localStorage.getItem("cadre.settings")!).localKeptBefore).toBe(before);
  });

  it("reads a document this version wrote on a fresh install as fresh", () => {
    const fresh = settingsFromDocument(JSON.stringify({ themeId: "quiet-editorial", localKeptFolders: [] }));
    expect(fresh.localKeptBefore).toBeUndefined();
  });

  it("keeps the folders of conversations written before the upgrade, however late the daemon reports them", async () => {
    const { store: config, documents } = machineStore({ [SETTINGS_DOC]: JSON.stringify({ themeId: "quiet-editorial" }) });
    const session = createSessionStore({ settings: adoptConfig(await resolveSettings(config), config) });
    const before = session.getState().localKeptBefore!;
    const after = new Date(Date.parse(before) + 60_000).toISOString();

    // The first list: the recent slice the daemon awaits at boot.
    session.getState().applyEvent({ type: "session.list.result", sessions: [mirrored("a", "C:/work/api/.claude/worktrees/x", OLD, "C:/work/api")] });
    expect(session.getState().localKeptFolders).toEqual(["cwd:c:/work/api"]);
    // An older transcript hydrated in the background, and a folder first used after the upgrade.
    session.getState().applyEvent({ type: "session.lifecycle", sessionId: "b", change: "created", summary: mirrored("b", "C:/scratch/notes", OLD) });
    session.getState().applyEvent({ type: "session.lifecycle", sessionId: "c", change: "created", summary: mirrored("c", "C:/new/thing", after) });
    expect(session.getState().localKeptFolders).toEqual(["cwd:c:/work/api", "cwd:c:/scratch/notes"]);

    // Sticky: the old conversation continued after the upgrade keeps its folder.
    session.getState().applyEvent({ type: "session.lifecycle", sessionId: "b", change: "updated", summary: mirrored("b", "C:/scratch/notes", after) } as never);
    expect(session.getState().localKeptFolders).toContain("cwd:c:/scratch/notes");

    await flushConfigWritesForTests();
    expect(settingsFromDocument(documents.get(SETTINGS_DOC)).localKeptFolders).toEqual(["cwd:c:/work/api", "cwd:c:/scratch/notes"]);
    expect(settingsFromDocument(documents.get(SETTINGS_DOC)).localKeptBefore).toBe(before);
  });

  it("keeps nothing from a relay context's sessions", async () => {
    const { store: config } = machineStore({ [SETTINGS_DOC]: JSON.stringify({ themeId: "quiet-editorial" }) });
    const session = createSessionStore({ settings: adoptConfig(await resolveSettings(config), config) });
    session.getState().upsertContext(emptyContext("relay", "wss://relay.test#u-1"));
    session.getState().applyEvent({ type: "session.list.result", sessions: [mirrored("a", "C:/work/api", OLD)] }, "wss://relay.test#u-1");
    expect(session.getState().localKeptFolders).toEqual([]);
  });

  it("keeps an unparseable document's folders in memory without writing over the document", () => {
    localStorage.setItem("cadre.settings", "{ \"themeId\": \"quiet-editorial\", }");
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.list.result", sessions: [mirrored("a", "C:/work/api", OLD)] });
    expect(store.getState().localKeptFolders).toEqual(["cwd:c:/work/api"]);
    // Left as it was, so it can still be recovered by hand.
    expect(localStorage.getItem("cadre.settings")).toBe("{ \"themeId\": \"quiet-editorial\", }");
  });

  it("treats an empty document as an upgrade, and writes its moment", () => {
    localStorage.setItem("cadre.settings", "");
    const before = createSessionStore().getState().localKeptBefore;
    expect(before).toBeDefined();
    expect(JSON.parse(localStorage.getItem("cadre.settings")!).localKeptBefore).toBe(before);
  });

  it("has boot write the document once when the upgrade moment was taken, and not otherwise", () => {
    expect(bootWritesSettings({ external: false }, { migrated: false, persist: true })).toBe(true);
    expect(bootWritesSettings({ external: false }, { migrated: false })).toBe(false);
    expect(bootWritesSettings({ external: true }, { migrated: false })).toBe(true);
    expect(bootWritesSettings({ external: false }, { migrated: true })).toBe(true);
  });

  it("treats a document that cannot be parsed as an upgrade, never as a fresh install", () => {
    const damaged = settingsFromDocument("{ \"themeId\": \"quiet-editorial\", }");
    expect(damaged.localKeptBefore).toBeDefined();
    expect(settingsFromDocument(JSON.stringify({ localKeptFolders: ["cwd:/a", 3, ""] })).localKeptFolders).toEqual(["cwd:/a"]);
  });

  it("treats a machine document it could not read as an upgrade", async () => {
    const failing: ConfigStore = { ...machineStore().store, async read() { throw new Error("EACCES"); } };
    const resolved = await resolveSettings(failing);
    expect(resolved.settings.localKeptBefore).toBeDefined();
  });
});

/**
 * The names local projects were given.
 *
 * The machine's registry has no name field -- it calls a project after its root folder's last
 * segment -- so the name lives here, keyed by that root folder's identity, which is what the chat
 * list names a project by and what the rename control hands back.
 */
describe("local project names", () => {
  beforeEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
  });
  afterEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
  });

  const ROOT = folderKey("local", "p-root");
  const root = { machineId: "local", projectId: "p-root" };

  it("stores a name and reads it back for the folder it was given for", () => {
    const store = createSessionStore();
    expect(projectName(store.getState().localProjectNames, root)).toBeUndefined();
    store.getState().renameLocalProject(ROOT, "Cadre Platform");
    expect(projectName(store.getState().localProjectNames, root)).toBe("Cadre Platform");
  });

  it("reads the stored name back on the next launch", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ localProjectNames: { [ROOT]: "Cadre Platform" } }));
    expect(projectName(createSessionStore().getState().localProjectNames, root)).toBe("Cadre Platform");
  });

  /**
   * **A rename writes even from a launch whose settings document could not be read**, which is the one
   * place this differs from keeping promoted folders, and the difference is the #944 rule itself: a
   * promotion is not something the user did, so it must not be the write that replaces a document boot
   * could not parse. A rename is the user's own action, like a pin, and those write regardless -- a
   * rename that silently did not would look like it worked and lose the name on the next launch.
   */
  it("writes from a launch whose settings document could not be read", () => {
    localStorage.setItem("cadre.settings", "{ \"themeId\": \"quiet-editorial\", }");
    const store = createSessionStore();
    expect(store.getState().localKeptVolatile).toBe(true);
    store.getState().renameLocalProject(ROOT, "Cadre Platform");
    expect(JSON.parse(localStorage.getItem("cadre.settings")!).localProjectNames).toEqual({ [ROOT]: "Cadre Platform" });
  });

  it("drops a name that is not a string, or is blank, rather than reading it as one", () => {
    const parsed = settingsFromDocument(JSON.stringify({
      localProjectNames: { "local:p-root": "Cadre Platform", "local:p-blank": "  ", "local:p-num": 4 },
    }));
    expect(parsed.localProjectNames).toEqual({ "local:p-root": "Cadre Platform" });
  });

  /**
   * **The whole point of the carry, end to end through the event path** — and it has to be this test
   * rather than the pure one, because what it really pins is the *order*: the carry is read off the
   * pre-event roster, so a call placed after the upsert below would find the promoted folder already
   * stripped of its parent and carry nothing. That ordering is invisible in `carryPromotedName`.
   */
  const daemonProject = (projectId: string, machineId: string, path: string, parentProjectId?: string) => ({
    projectId,
    machineId,
    name: path.split("/").pop() ?? path,
    path,
    ...(parentProjectId === undefined ? {} : { parentProjectId }),
    vcs: {
      kind: "git" as const,
      refKind: "branch",
      capabilities: { isolation: "none" as const, branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
    },
    defaultRef: "main",
    health: "ok" as const,
  });

  it("keeps the name when the daemon promotes another folder to root", () => {
    const store = createSessionStore();
    const root = daemonProject("p-root", "local", "/work/root");
    const child = daemonProject("p-child", "local", "/work/child", "p-root");
    store.getState().applyEvent({ type: "project.lifecycle", change: "added", project: root });
    store.getState().applyEvent({ type: "project.lifecycle", change: "added", project: child });
    store.getState().renameLocalProject(ROOT, "Cadre Platform");

    // The daemon removes the root and promotes the first folder filed under it -- `Removed` first,
    // then the promoted folder with no parent (`ProjectRegistry::remove` -> `emit_refiled`).
    store.getState().applyEvent({ type: "project.lifecycle", change: "removed", project: root });
    store.getState().applyEvent({
      type: "project.lifecycle", change: "added",
      project: daemonProject("p-child", "local", "/work/child"),
    });

    expect(projectName(store.getState().localProjectNames, { machineId: "local", projectId: "p-child" }))
      .toBe("Cadre Platform");
  });

  it("writes the carried name, so it survives a relaunch", () => {
    // The carry cannot be recomputed: it is read off the roster before the promoted folder lost its
    // parent, and that state is gone next launch. So it is written like any other settled setting.
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "project.lifecycle", change: "added",
      project: daemonProject("p-child", "local", "/work/child", "p-root"),
    });
    store.getState().renameLocalProject(ROOT, "Cadre Platform");
    store.getState().applyEvent({
      type: "project.lifecycle", change: "added",
      project: daemonProject("p-child", "local", "/work/child"),
    });
    expect(settingsFromDocument(localStorage.getItem("cadre.settings") ?? undefined).localProjectNames)
      .toEqual({ [folderKey("local", "p-child")]: "Cadre Platform" });
  });
});

/**
 * The Summary card's remembered defaults (#1031): global, one per mode, in the machine's config
 * document like the other GUI settings, so a card closed in wide mode stays closed after a relaunch.
 */
describe("the Summary card's defaults", () => {
  beforeEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });
  afterEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });

  it("starts pinned in wide mode and closed in narrow mode", () => {
    expect(settingsFromDocument(undefined).summaryCard).toEqual({ wide: true, narrow: false });
    expect(createSessionStore().getState().summaryCard).toEqual({ wide: true, narrow: false });
  });

  it("keeps each mode's choice in the machine's config document", async () => {
    const { store, documents } = machineStore();
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ settings });

    session.getState().setSummaryCardDefault("wide", false);
    session.getState().setSummaryCardDefault("narrow", true);
    await flushConfigWritesForTests();

    expect(settingsIn(documents).summaryCard).toEqual({ wide: false, narrow: true });
    expect(createSessionStore({ settings: settingsFromDocument(documents.get(SETTINGS_DOC)) })
      .getState().summaryCard).toEqual({ wide: false, narrow: true });
  });

  it("reads a hand-edited value per mode, keeping the other mode's good one", () => {
    expect(settingsFromDocument(JSON.stringify({ summaryCard: { wide: "no", narrow: true } })).summaryCard)
      .toEqual({ wide: true, narrow: true });
    expect(settingsFromDocument(JSON.stringify({ summaryCard: 7 })).summaryCard).toEqual({ wide: true, narrow: false });
  });
});

describe("the card's folds and the subagents view", () => {
  beforeEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });
  afterEach(() => {
    localStorage.clear();
    resetConfigLocationForTests();
    resetCredentialLocationForTests();
  });

  it("writes on a fold, withdraws on an unfold, and does not write when neither changes", async () => {
    const { store, documents, writes } = machineStore();
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ settings });

    session.getState().setSummarySectionFolded("subagents", true);
    await flushConfigWritesForTests();
    expect(settingsIn(documents).summaryCardSections).toEqual({ subagents: true });

    /*
      **The guard, exercised through the write count rather than the final document.** Comparing
      JSON alone cannot tell a no-op from a write that happened to be redundant, and the early
      return is exactly what stops a re-render from rewriting a document that is rewritten whole -
      a section draws on every streamed token, so an unguarded setter is a write per token.
    */
    const settled = writes.length;
    session.getState().setSummarySectionFolded("subagents", true);
    await flushConfigWritesForTests();
    expect(writes).toHaveLength(settled);

    // A real change still writes, so the guard is not simply "never writes".
    session.getState().setSummarySectionFolded("outputs", true);
    await flushConfigWritesForTests();
    expect(writes.length).toBeGreaterThan(settled);

    session.getState().setSummarySectionFolded("subagents", false);
    await flushConfigWritesForTests();
    expect(settingsFromDocument(documents.get(SETTINGS_DOC)).summaryCardSections).toEqual({ outputs: true });
  });

  it("keeps each session's subagents view, withdraws `default`, and is stable on a repeat", async () => {
    const { store, documents, writes } = machineStore();
    const settings = adoptConfig(await resolveSettings(store), store);
    const session = createSessionStore({ settings });

    session.getState().setSummarySubagentsView("s-1", "allRunning");
    session.getState().setSummarySubagentsView("s-2", "all");
    await flushConfigWritesForTests();
    expect(session.getState().summarySubagents).toEqual({ "s-1": "allRunning", "s-2": "all" });

    /*
      A repeat of the **most recent** write returns the same map by identity, so the store's
      `next === current` guard skips the write entirely - the property that keeps a live subagent
      list, which re-derives on every streamed event, from rewriting the document per event.

      The most recent, not just any key: re-writing an older one has to move it to the end of the
      insertion order, or the cap in `trimViews` would eventually evict the entry the reader is
      using. So that case legitimately produces a new map, which is `roundMemory`'s rule.
    */
    const held = session.getState().summarySubagents;
    const settled = writes.length;
    session.getState().setSummarySubagentsView("s-2", "all");
    await flushConfigWritesForTests();
    expect(session.getState().summarySubagents).toBe(held);
    expect(writes).toHaveLength(settled);

    // `default` is the absence of an entry, not a stored one: the document does not grow a row per
    // session the reader opened and looked at.
    session.getState().setSummarySubagentsView("s-2", "default");
    await flushConfigWritesForTests();
    expect(settingsIn(documents).summarySubagents).toEqual({ "s-1": "allRunning" });
    expect(createSessionStore({ settings: settingsFromDocument(documents.get(SETTINGS_DOC)) })
      .getState().summarySubagents).toEqual({ "s-1": "allRunning" });
  });

  /*
    The cap has to bind the **live** map, not only the loader. An earlier revision copied the map by
    hand in the setter and capped only on the way in, so a session could grow it past the cap and
    the next launch silently dropped the folds it trimmed. Driven through the store's own setter.
  */
  it("caps the plugin folds as they are made, not only when the document is read back", () => {
    const session = createSessionStore();
    session.getState().setSummarySectionFolded("plan", true);
    for (let i = 0; i < MAX_REMEMBERED_SECTIONS + 10; i += 1) {
      session.getState().setSummarySectionFolded(`acme.p${i}:sec`, true);
    }
    const live = session.getState().summaryCardSections;
    expect(Object.keys(live).filter((id) => id.includes(":"))).toHaveLength(MAX_REMEMBERED_SECTIONS);
    // The built-in survived every one of those writes.
    expect(live.plan).toBe(true);
  });

  it("reads a hand-edited value, dropping ids that are no longer sections and states that are not states", () => {
    const parsed = settingsFromDocument(JSON.stringify({
      summaryCardSections: { subagents: true, "git-changes": true, "not-a-section": true, outputs: false },
      summarySubagents: { "s-1": "all", "s-2": "nonsense", "s-3": "default", "s-4": 7 },
    }));
    // `git-changes` is gone with the built-in git sections; the plugin's section folds under its own id.
    expect(parsed.summaryCardSections).toEqual({ subagents: true });
    expect(parsed.summarySubagents).toEqual({ "s-1": "all" });
  });
});
