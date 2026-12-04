/**
 * Where this target keeps **the config CADRE owns**: settings, scope selection memory, user themes.
 *
 * # What this unifies
 *
 * One product had four storage mechanisms for its configuration. `cadre.settings` in the webview's
 * `localStorage` held the daemon url, the theme, the locale, the fonts, the keybindings and the
 * scope selection memory. User themes were files in `$APPCONFIG/themes`, written by the page through
 * `tauri-plugin-fs`. Credentials were in `~/.cadre/accounts`. And `~/.cadre` was already the root the
 * CLI and the daemon use — so `$APPCONFIG` was a third root, and `localStorage` was a store that is
 * not the machine at all: clearing site data, moving a webview profile, or running the packaged app
 * beside `pnpm dev` each silently lost config the user had set.
 *
 * There is one seam now, with one implementation per target. On the desktop every document is a file
 * under `~/.cadre/gui/`; in a browser tab they are `localStorage` keys, because a tab has no
 * `~/.cadre` and no Rust in the page. The split is real and permanent, which is why it is an
 * interface rather than a migration in progress — the same reasoning `CredentialStore` records.
 *
 * # Credentials are deliberately *not* documents here
 *
 * `credentials.ts` shells out to the `cadre` sidecar, because the CLI and the daemon read those same
 * files and a second implementation of the format would let sign-out semantics drift. Nothing outside
 * the GUI reads *these* documents, so the Tauri shell writes them directly (`src-tauri/config.rs`).
 * That difference matters in practice rather than in theory: `cadre_credentials_list` fails outright
 * when the sidecar is missing — a checkout that has not run `cargo build`, a partial install — and a
 * forgotten theme or project selection must not be another casualty of that.
 *
 * # A document name is not a path
 *
 * Callers name documents (`"settings"`, `"themes/solarized"`); the Rust side decides where they land
 * and refuses anything that is not one or two `[A-Za-z0-9._-]` segments. That is what let the
 * `fs:allow-*` permissions and the `fs:scope` over `$APPCONFIG/themes` be **deleted** rather than
 * extended: the page can no longer name a path at all.
 */
export interface ConfigStore {
  /**
   * Whether the durable copy lives outside `localStorage`.
   *
   * Readers key their own persistence off this: when the machine holds the real copy, writing a
   * second one into `localStorage` would recreate the two-stores-that-disagree problem the move
   * exists to remove — and would leave config in the webview profile it was moved out of.
   */
  readonly external: boolean;
  /**
   * One document, or `undefined` when it does not exist.
   *
   * The distinction is load-bearing, and it is the lesson `credentials.ts` records about signed-out
   * records: `undefined` (never written) is what licenses the one-time migration of the
   * `localStorage` copy, while a document that exists and happens to be *empty* must suppress it.
   * Collapsing the two would let a stale webview blob resurrect config the user has since changed,
   * on every launch.
   */
  read(name: string): Promise<string | undefined>;
  /** Replace one document wholesale. These are small and read as a unit; there is no patch. */
  write(name: string, body: string): Promise<void>;
  /** Every document directly under `prefix`. For themes, the one config that is a set. */
  list(prefix: string): Promise<{ name: string; contents: string }[]>;
  /** Optional metadata-only listing of document names under `prefix`, avoiding body reads. */
  listNames?(prefix: string): Promise<string[]>;
  /** Optional prefix-head listing returning at most `maxBytes` of each document under `prefix`. */
  listHeads?(prefix: string, maxBytes: number): Promise<{ name: string; head: string }[]>;
  remove(name: string): Promise<void>;
  /**
   * Bring pre-unification themes across from wherever this target used to keep them, once.
   *
   * Themes were the one config the webview wrote **outside** `~/.cadre` - files in
   * `$APPCONFIG/themes`, through `tauri-plugin-fs`. That plugin is gone, so without this a user who
   * had exported a theme would find it silently missing: the new reader would list an empty
   * directory and report no error at all. Raised by an independent review.
   *
   * Idempotent, and a no-op on the web target, which never had a second location.
   */
  importLegacyThemes(): Promise<number>;
}

/** The settings blob's document name. */
export const SETTINGS_DOC = "settings";
/** The prefix user themes live under. One document per theme, named by its id. */
export const THEMES_PREFIX = "themes";

/**
 * `localStorage` keys for the local implementation.
 *
 * `settings` keeps its **historical** key rather than moving under the new prefix, so browser mode is
 * byte-identical to before this seam existed. It is the target with no alternative, so it is the one
 * that must not regress — and a rename there would be a migration for every existing tab, bought for
 * nothing but tidiness.
 */
const SETTINGS_KEY = "cadre.settings";
const DOC_PREFIX = "cadre.config.";

function keyFor(name: string): string {
  return name === SETTINGS_DOC ? SETTINGS_KEY : `${DOC_PREFIX}${name}`;
}

function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  let bytes = 0;
  let cut = 0;
  while (cut < text.length) {
    const code = text.charCodeAt(cut);
    const isSurrogate = code >= 0xd800 && code <= 0xdbff && cut + 1 < text.length;
    const stepChars = isSurrogate ? 2 : 1;
    const stepBytes = isSurrogate ? 4 : code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    if (bytes + stepBytes > maxBytes) break;
    bytes += stepBytes;
    cut += stepChars;
  }
  return text.slice(0, cut);
}

/** Whether a Tauri IPC bridge is reachable from this page. */
function hasTauriBridge(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * The web target's store, and the desktop target's fallback.
 *
 * `external: false`, so every reader keeps its `localStorage` behaviour exactly as it shipped.
 */
export function createLocalConfigStore(): ConfigStore {
  return {
    external: false,
    async read(name) {
      if (typeof localStorage === "undefined") return undefined;
      // `null` from `getItem` means absent, which is the `undefined` this contract uses; an empty
      // string is a document that exists and is empty, and must not be confused with it.
      return localStorage.getItem(keyFor(name)) ?? undefined;
    },
    async write(name, body) {
      if (typeof localStorage === "undefined") return;
      try {
        localStorage.setItem(keyFor(name), body);
      } catch {
        /* ignore quota / disabled storage, as `saveSettings` always has */
      }
    },
    async list(prefix) {
      if (typeof localStorage === "undefined") return [];
      const wanted = `${DOC_PREFIX}${prefix}/`;
      const out: { name: string; contents: string }[] = [];
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key === null || !key.startsWith(wanted)) continue;
        const contents = localStorage.getItem(key);
        if (contents !== null) out.push({ name: key.slice(DOC_PREFIX.length), contents });
      }
      // Sorted for the reason the Rust side sorts: a theme list that reorders between launches
      // reads as a bug, and `localStorage` key order is not specified.
      return out.sort((a, b) => a.name.localeCompare(b.name));
    },
    async listNames(prefix) {
      if (typeof localStorage === "undefined") return [];
      const wanted = `${DOC_PREFIX}${prefix}/`;
      const out: string[] = [];
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key === null || !key.startsWith(wanted)) continue;
        out.push(key.slice(DOC_PREFIX.length));
      }
      return out.sort((a, b) => a.localeCompare(b));
    },
    async listHeads(prefix, maxBytes) {
      const items = await this.list(prefix);
      return items.map(({ name, contents }) => ({ name, head: sliceUtf8Head(contents, maxBytes) }));
    },
    async remove(name) {
      if (typeof localStorage === "undefined") return;
      localStorage.removeItem(keyFor(name));
    },
    async importLegacyThemes() {
      // A browser tab never had a second location to import from.
      return 0;
    },
  };
}

/**
 * The desktop target's store: `~/.cadre/gui/`, through the four `cadre_config_*` commands.
 *
 * The fallback is the dev path, not a safety net — `tauriPlatform` is the default target for
 * `pnpm dev`, the scenario harness and jsdom as well as for a packaged window, and in the first three
 * there is no IPC to call. Without it every scenario and every e2e run would start with no config and
 * write none. The same asymmetry `createTauriCredentialStore` and `getAppVersion` branch on.
 */
export function createTauriConfigStore(
  fallback: ConfigStore,
  invoker: () => Promise<<T>(command: string, args?: Record<string, unknown>) => Promise<T>> = async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke as <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  },
): ConfigStore {
  return {
    external: hasTauriBridge(),
    async read(name) {
      if (!hasTauriBridge()) return fallback.read(name);
      const invoke = await invoker();
      const body = await invoke<string | null>("cadre_config_read", { name });
      return body ?? undefined;
    },
    async write(name, body) {
      if (!hasTauriBridge()) return fallback.write(name, body);
      const invoke = await invoker();
      await invoke<void>("cadre_config_write", { name, body });
    },
    async list(prefix) {
      if (!hasTauriBridge()) return fallback.list(prefix);
      const invoke = await invoker();
      // `[name, contents]` pairs, which is how a Rust `Vec<(String, String)>` serialises.
      const pairs = await invoke<[string, string][]>("cadre_config_list", { prefix });
      return pairs.map(([name, contents]) => ({ name, contents }));
    },
    async listNames(prefix) {
      if (!hasTauriBridge()) {
        return fallback.listNames ? fallback.listNames(prefix) : (await fallback.list(prefix)).map(({ name }) => name);
      }
      const invoke = await invoker();
      return invoke<string[]>("cadre_config_list_names", { prefix });
    },
    async listHeads(prefix, maxBytes) {
      if (!hasTauriBridge()) {
        return fallback.listHeads
          ? fallback.listHeads(prefix, maxBytes)
          : (await fallback.list(prefix)).map(({ name, contents }) => ({ name, head: sliceUtf8Head(contents, maxBytes) }));
      }
      const invoke = await invoker();
      const pairs = await invoke<[string, string][]>("cadre_config_list_heads", { prefix, maxBytes });
      return pairs.map(([name, head]) => ({ name, head }));
    },
    async remove(name) {
      if (!hasTauriBridge()) return fallback.remove(name);
      const invoke = await invoker();
      await invoke<void>("cadre_config_remove", { name });
    },
    async importLegacyThemes() {
      if (!hasTauriBridge()) return fallback.importLegacyThemes();
      const invoke = await invoker();
      return invoke<number>("cadre_config_import_legacy_themes");
    },
  };
}

/**
 * A store that holds nothing, for fixtures that need a whole `Platform` and do not exercise config.
 *
 * Named rather than repeated per fixture so that adding a method to {@link ConfigStore} is one edit
 * here, and so a fixture cannot quietly disagree with the real local store about what an empty one
 * does. The same role `emptyCredentialStore` plays.
 */
export const emptyConfigStore: ConfigStore = {
  external: false,
  async read() {
    return undefined;
  },
  async write() {
    /* nothing to keep */
  },
  async list() {
    return [];
  },
  async listNames() {
    return [];
  },
  async listHeads() {
    return [];
  },
  async remove() {
    /* nothing to drop */
  },
  async importLegacyThemes() {
    return 0;
  },
};
