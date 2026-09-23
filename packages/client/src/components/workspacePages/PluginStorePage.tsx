import { PluginIcon } from "../pluginIcon.js";
import { useChatListModel } from "../use-chat-list.js";
import { pluginProjectTargets } from "../PluginSidebar.js";
import { contributionOffered, contributionScope, isPluginInstalled } from "../../workbench/pluginScope.js";
import { contributionAvailability, openPlugin, type PluginUnavailableReason } from "../openPlugin.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Loader2,
  Puzzle,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import type {
  MachinePluginStateMsg,
  PluginCatalogEntryMsg,
  PluginInstallRequestMsg,
  PluginSettingFieldMsg,
} from "@cadre/protocol";
import { useController, useSessionState, useStoreApi } from "../../react/context.js";
import { selectLocalMachineId } from "../../store/context.js";
import { useLocale, useT, type MessageKey } from "../../i18n/index.js";
import { Input } from "../ui/input.js";
import { FOCUS_RING } from "../ui/focus.js";
import { cn } from "../../lib/utils.js";
import { pluginThemeOf } from "../../theme/pluginThemes.js";
import { selectAvailableThemes } from "../../theme/availableThemes.js";
import type { Theme } from "../../theme/schema.js";
import { isWritable, machineAccessState, useMachineManageable, useMachineWritable } from "../MachinePermissionIcon.js";
import { Button } from "../ui/button.js";
import {
  itemForValue,
  NOTHING_ITEM,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  valueForItem,
} from "../ui/select.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.js";
import { closeWorkspacePage, getWorkspaceRoute, openMachineSettings } from "./route.js";
import { PluginInstallDialog, type PluginInstallDetails } from "./PluginInstallDialog.js";
import { PluginCatalogList, type CatalogState } from "./PluginCatalogList.js";
import { canInstallFromFile, parseInstallUrl, type InstallUrlRefusal } from "./pluginInstallSources.js";
import { pickPluginArchive } from "../../tauri/pluginArchive.js";
import { hasTauriBridge } from "../../store/credentials.js";
import { createRegistryClient, type RegistryClient } from "../../plugins/registryClient.js";
import { shouldCheckCatalog } from "../../plugins/catalogCheck.js";
import { updatesFor, type PluginUpdate } from "../../plugins/pluginUpdates.js";
import { BUILD_VERSION } from "../../platform/buildVersion.js";
import { useLocalDaemonControls } from "../../daemon/context.js";

type PluginState = MachinePluginStateMsg;
type Contribution = PluginState["manifest"]["contributions"][number];

const KIND_KEYS: Record<Contribution["kind"], MessageKey> = {
  editor: "workspace.pluginStore.kindEditor",
  widget: "workspace.pluginStore.kindWidget",
  theme: "workspace.pluginStore.kindTheme",
  service: "workspace.pluginStore.kindService",
};

/** Why the Store could not open a plugin, in the reader's words. */
const REFUSAL_KEYS = {
  "disabled-on-machine": "workspace.pluginStore.refusedDisabled",
  "not-installed": "workspace.pluginStore.refusedNotInstalled",
  "machine-offline": "workspace.pluginStore.refusedOffline",
  "machine-unknown": "workspace.pluginStore.refusedOffline",
  "level-out-of-range": "workspace.pluginStore.refusedNoProject",
  "no-frame-bundle": "workspace.pluginStore.refusedNoBundle",
  "daemon-too-old": "workspace.pluginStore.refusedOutdated",
} as const satisfies Record<PluginUnavailableReason, MessageKey>;

const PERMISSION_KEYS = {
  network: "workspace.pluginStore.permissionNetwork",
  storage: "workspace.pluginStore.permissionStorage",
  downloads: "workspace.pluginStore.permissionDownloads",
} as const satisfies Record<PluginState["manifest"]["permissions"][number], MessageKey>;

function contributionName(contribution: Contribution): string {
  return "title" in contribution ? contribution.title : contribution.name;
}

/**
 * The provenance badge a tile or card wears, or `undefined` for none.
 *
 * Only the sources a person can *do* something about are named: `bundled` ships with the app and
 * cannot be uninstalled; `url` and `path` were put there by hand, outside any registry, and are
 * theirs to keep in step. A `registry` install is the ordinary case and wears nothing -- as does an
 * entry with no `installed` at all, which is a daemon that predates packages.
 */
function sourceBadgeKey(plugin: PluginState): MessageKey | undefined {
  switch (plugin.installed?.source) {
    case "bundled": return "workspace.pluginStore.badgeBundled";
    case "url":
    case "path": return "workspace.pluginStore.badgeSideloaded";
    default: return undefined;
  }
}

/** The small provenance badge itself; nothing when {@link sourceBadgeKey} names none. */
function SourceBadge({ plugin }: { plugin: PluginState }) {
  const t = useT();
  const key = sourceBadgeKey(plugin);
  if (key === undefined) return null;
  return (
    <span data-testid="plugin-source-badge" className="shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-[10px] text-muted-foreground">
      {t(key)}
    </span>
  );
}

/** A manifest string in the reader's language when the plugin ships one, else as written. */
function localized(text: string, translations: Readonly<Record<string, string>> | undefined, locale: string): string {
  return translations?.[locale] ?? translations?.[locale.split("-")[0] ?? locale] ?? text;
}

/**
 * The settings a plugin's manifest declares, read from and written to the daemon as one form.
 *
 * Generic by design: the host knows three kinds of field and nothing about what they mean, so a
 * second plugin gets a form by declaring `settings`. Secrets are write-only -- the daemon reports
 * which are set, the input starts blank, and a blank input on save keeps what is stored; clearing
 * is an explicit checkbox. Values are sent whole (every non-secret field) so an emptied box clears
 * its key rather than being skipped.
 */
function PluginSettingsForm({ machineId, plugin, writable }: { machineId: string; plugin: PluginState; writable: boolean }) {
  const t = useT();
  const locale = useLocale();
  const controller = useController();
  const fields = plugin.manifest.settings ?? [];
  const pluginId = plugin.manifest.id;
  const [values, setValues] = useState<Record<string, string>>({});
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({});
  const [secretClears, setSecretClears] = useState<ReadonlySet<string>>(() => new Set());
  const [secretsSet, setSecretsSet] = useState<readonly string[]>([]);
  const [phase, setPhase] = useState<"loading" | "ready" | "saving" | "saved" | "readFailed" | "saveFailed">("loading");
  const [message, setMessage] = useState<string>();
  const generation = useRef(0);

  useEffect(() => {
    const mine = ++generation.current;
    setPhase("loading");
    controller.readPluginConfig(machineId, pluginId).then(
      (snapshot) => {
        if (generation.current !== mine) return;
        setValues({ ...snapshot.values });
        setSecretsSet(snapshot.secretsSet);
        setSecretDrafts({});
        setSecretClears(new Set());
        setPhase("ready");
      },
      (reason: unknown) => {
        if (generation.current !== mine) return;
        setMessage(reason instanceof Error ? reason.message : String(reason));
        setPhase("readFailed");
      },
    );
    return () => {
      generation.current += 1;
    };
  }, [controller, machineId, pluginId]);

  async function save() {
    const mine = generation.current;
    setPhase("saving");
    setMessage(undefined);
    const nextValues: Record<string, string> = {};
    for (const field of fields) {
      if (field.kind !== "secret") nextValues[field.key] = values[field.key] ?? "";
    }
    const nextSecrets: Record<string, string | null> = {};
    for (const field of fields) {
      if (field.kind !== "secret") continue;
      const draft = secretDrafts[field.key] ?? "";
      if (draft.length > 0) nextSecrets[field.key] = draft;
      else if (secretClears.has(field.key)) nextSecrets[field.key] = null;
    }
    try {
      const snapshot = await controller.writePluginConfig(
        machineId,
        pluginId,
        nextValues,
        Object.keys(nextSecrets).length > 0 ? nextSecrets : undefined,
      );
      if (generation.current !== mine) return;
      setValues({ ...snapshot.values });
      setSecretsSet(snapshot.secretsSet);
      setSecretDrafts({});
      setSecretClears(new Set());
      setPhase("saved");
    } catch (reason) {
      if (generation.current !== mine) return;
      setMessage(reason instanceof Error ? reason.message : String(reason));
      setPhase("saveFailed");
    }
  }

  const disabled = !writable || phase === "loading" || phase === "saving" || phase === "readFailed";
  const control = (field: PluginSettingFieldMsg) => {
    const id = `plugin-setting-${pluginId}-${field.key}`;
    const label = localized(field.label, field.labels, locale);
    const description = field.description === undefined ? undefined : localized(field.description, field.descriptions, locale);
    if (field.kind === "select") {
      /*
        **A stored value the manifest no longer offers is a row of its own.**

        Reachable, and worse than it looks: the config file outlives the manifest version that
        wrote it, and a plugin's own service writes there too. Without the row the value matches no
        item, and a Radix select does not merely *display* that badly -- it **clears it**. The
        hidden native `<select>` Radix keeps for form compatibility (`SelectBubbleInput`) is synced
        by assigning the value and dispatching `change`; a value no `<option>` carries lands as
        `""`, and that comes back through `onValueChange` as a real edit. Measured here: a stored
        `retired-engine` became `""` two renders after it loaded, and Save would then have written
        that over the setting. So this row is what keeps a setting nobody touched.

        Labelled as itself, untranslated: the value is a plugin's own string, like a model id.

        **The `key` is part of the same fix and is not cosmetic.** Rendering the row is not enough
        when it *arrives* with the value: Radix collects its native options in an effect, so on the
        render where `stored` and its new row appear together the bubble syncs first, against the
        old option set, and clears the value anyway. A changed `key` makes that transition a mount
        instead, where the value and its option are present in the same first render and there is
        nothing to sync. (Both halves raised by an independent review, which had the display defect
        right and the destructive one still hidden underneath it.)
      */
      const stored = values[field.key] ?? "";
      const offered = field.options ?? [];
      const retired = stored !== "" && !offered.some((option) => option.value === stored);
      return (
        <label key={field.key} className="grid gap-1 text-xs" htmlFor={id}>
          <span className="font-medium">{label}</span>
          {/*
            Values are encoded rather than compared against a reserved string: these options come
            out of a third-party manifest, so any spelling reserved here is one a plugin author
            could legitimately declare. See `ui/select.tsx`.
          */}
          <Select
            key={retired ? `retired:${stored}` : "offered"}
            value={stored === "" ? NOTHING_ITEM : itemForValue(stored)}
            disabled={disabled}
            onValueChange={(next) =>
              setValues((current) => ({ ...current, [field.key]: valueForItem(next) }))
            }
          >
            <SelectTrigger id={id} size="sm" className="w-full bg-background">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NOTHING_ITEM}>{"—"}</SelectItem>
              {offered.map((option) => (
                <SelectItem key={option.value} value={itemForValue(option.value)}>
                  {localized(option.label, option.labels, locale)}
                </SelectItem>
              ))}
              {retired ? <SelectItem value={itemForValue(stored)}>{stored}</SelectItem> : null}
            </SelectContent>
          </Select>
          {description ? <span className="text-muted-foreground">{description}</span> : null}
        </label>
      );
    }
    if (field.kind === "secret") {
      const isSet = secretsSet.includes(field.key);
      return (
        <div key={field.key} className="grid gap-1 text-xs">
          <label className="font-medium" htmlFor={id}>{label}</label>
          <Input
            id={id}
            type="password"
            autoComplete="off"
            className="h-8 text-xs"
            value={secretDrafts[field.key] ?? ""}
            placeholder={isSet ? "••••••••" : field.placeholder}
            disabled={disabled}
            onChange={(event) => setSecretDrafts((current) => ({ ...current, [field.key]: event.target.value }))}
          />
          <span className="text-muted-foreground">
            {isSet ? t("workspace.pluginStore.secretSet") : t("workspace.pluginStore.secretUnset")}
            {description ? ` ${description}` : ""}
          </span>
          {isSet ? (
            <label className="flex items-center gap-1.5 text-muted-foreground">
              <input
                type="checkbox"
                checked={secretClears.has(field.key)}
                disabled={disabled}
                onChange={(event) => setSecretClears((current) => {
                  const next = new Set(current);
                  if (event.target.checked) next.add(field.key); else next.delete(field.key);
                  return next;
                })}
              />
              {t("workspace.pluginStore.secretClear")}
            </label>
          ) : null}
        </div>
      );
    }
    return (
      <label key={field.key} className="grid gap-1 text-xs" htmlFor={id}>
        <span className="font-medium">{label}</span>
        <Input
          id={id}
          className="h-8 text-xs"
          value={values[field.key] ?? ""}
          placeholder={field.placeholder}
          disabled={disabled}
          onChange={(event) => setValues((current) => ({ ...current, [field.key]: event.target.value }))}
        />
        {description ? <span className="text-muted-foreground">{description}</span> : null}
      </label>
    );
  };

  return (
    <section aria-labelledby="plugin-store-settings">
      <h3 id="plugin-store-settings" className="flex items-center gap-2 text-sm font-medium">
        <Settings2 className="h-4 w-4 text-muted-foreground" aria-hidden />
        {t("workspace.pluginStore.settings")}
      </h3>
      <form
        className="mt-2 grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {fields.map(control)}
        {!writable ? <p className="text-xs text-muted-foreground">{t("workspace.pluginStore.settingsReadOnly")}</p> : null}
        <div className="flex items-center gap-3">
          <Button type="submit" size="sm" disabled={disabled}>
            {phase === "saving" ? t("workspace.pluginStore.settingsSaving") : t("workspace.pluginStore.settingsSave")}
          </Button>
          <span role="status" className={cn("text-xs", phase === "saveFailed" || phase === "readFailed" ? "text-destructive" : "text-muted-foreground")}>
            {phase === "loading" ? t("workspace.pluginStore.settingsLoading") : null}
            {phase === "saved" ? t("workspace.pluginStore.settingsSaved") : null}
            {phase === "readFailed" ? t("workspace.pluginStore.settingsReadFailed", { message: message ?? "" }) : null}
            {phase === "saveFailed" ? t("workspace.pluginStore.settingsFailed", { message: message ?? "" }) : null}
          </span>
        </div>
      </form>
    </section>
  );
}


/** A section heading in the store: the title on the left, an optional aside on the right, a rule under both. */
function SectionHeading({ id, title, aside }: { id: string; title: string; aside?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-border pb-2">
      <h3 id={id} className="min-w-0 break-words text-base font-semibold">{title}</h3>
      {aside ? <span className="shrink-0 text-xs text-muted-foreground">{aside}</span> : null}
    </div>
  );
}

const KIND_ORDER: readonly Contribution["kind"][] = ["editor", "widget", "theme", "service"];
type KindFilter = Contribution["kind"] | "all";

/** Why a pasted URL was refused, in the reader's words. Reported beside the box, never sent. */
const URL_REFUSAL_KEYS = {
  empty: "workspace.pluginStore.packageUrlEmpty",
  unparsable: "workspace.pluginStore.packageUrlUnparsable",
  scheme: "workspace.pluginStore.packageUrlScheme",
  tooLong: "workspace.pluginStore.packageUrlTooLong",
} as const satisfies Record<InstallUrlRefusal, MessageKey>;

/**
 * What a pending *delete* is about. Three shapes because the command takes two forms and one of
 * those forms means two different things to a person:
 *
 * - `package` -- an installed package, removed by the id it provides.
 * - `revert` -- the same command against a package that shadows a bundled twin, which is why the
 *   confirmation says the bundled version comes back rather than that the plugin goes away.
 * - `directory` -- a *Not loaded* row, which has no id to name it by. The directory is root-relative
 *   (`hello-frame/1.0.0`), which is all the daemon ever sends and all it accepts.
 */
type DeleteTarget =
  | { kind: "package" | "revert"; pluginId: string; pluginName: string }
  | { kind: "directory"; directory: string };

/**
 * The bundled-plugin catalog. Installation deliberately remains the daemon's existing enable bit.
 *
 * Laid out the way a plugin marketplace reads: a title and a search box, the installed plugins as a
 * strip of labelled tiles, a type filter, then responsive cards with full names and separate actions.
 * The roster the daemon reports *is* the catalog -- every manifest it
 * knows is one this build bundles -- so there is one list, and an installed plugin appears both in
 * the strip and, with its Open/Uninstall actions, in its row.
 */
export function PluginStorePage({
  preferredMachineId,
  registryClientForTests,
}: {
  preferredMachineId?: string;
  /**
   * A registry to talk to instead of the one the setting names.
   *
   * The **only** seam this page has for the network, and it exists because the alternative is worse:
   * a scenario or a unit test that stubbed the ambient `fetch` would be stubbing the whole page's
   * network, including the daemon transport, to reach one client. Nothing in the app passes it.
   */
  registryClientForTests?: RegistryClient;
}) {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const projectModel = useChatListModel();
  const projectTargets = pluginProjectTargets(projectModel);
  const localMachineId = useSessionState(selectLocalMachineId);
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const activeSession = useSessionState((s) => activeSessionId ? s.sessions.get(activeSessionId) : undefined);
  const installedSet = useSessionState((s) => s.installedPlugins);
  /*
    Whose plugins this page is about. The route's machine when it named one (a machine's settings
    page opened the store *for that machine*); else the active session's, because a plugin is
    opened for a session and the session lives somewhere; else the local machine. Any machine the
    active context knows is addressable: the daemon answers plugin commands under the caller's share
    role and the transport routes them by machine, so this page no longer has a "local only" card.
  */
  const [chosenMachineId, setChosenMachineId] = useState<string>();
  // The roster map itself -- a stable reference the store replaces on change -- so everything
  // derived below is derived in render rather than by selectors that mint a new value per call
  // (which `useSyncExternalStore` would read as a snapshot that never settles).
  const machineRows = useSessionState((s) => s.machines);
  const contextId = useSessionState((s) => s.active.contextId);
  const machineIds = [...machineRows.keys()];
  const known = (id: string | undefined) => (id !== undefined && machineRows.has(id) ? id : undefined);
  // A machine picked on this page beats the route's, which beats the session's, which beats this
  // box; with none of those, the first online machine the context lists -- and the picker in the
  // header is how a reader with several moves off it.
  const machineId = known(chosenMachineId) ?? known(preferredMachineId) ?? known(activeSession?.machineId) ?? known(localMachineId)
    ?? [...machineRows.values()].find((row) => row.online !== false)?.machineId ?? machineIds[0];
  const machine = machineId ? machineRows.get(machineId) : undefined;
  const plugins = machine?.plugins;
  // Which Node the daemon would run a service with, from its last `machine.node.result`. Absent
  // until the read below lands; absent never reads as "no Node".
  const nodeRuntime = machine?.nodeRuntime;
  const offline = machine?.online === false;
  /*
    Who may install: this box's owner is always its owner; on a remote machine the daemon refuses
    anyone but the machine's owner (`RelayPluginsHost`: any role reads, `Owner` writes), and of the
    relay's two verdicts `manage` is the one that tracks that, not `write` -- a workspace member
    writes to the machine's sessions and may not reconfigure the machine. An honest UI, not the
    enforcement: the daemon still says no to a button this gets wrong.
  */
  const writableHere = useMachineWritable(machineId ?? "");
  const manageable = useMachineManageable(machineId ?? "");
  const isThisBox = machineId !== undefined && machineId === localMachineId;
  const writable = isThisBox ? writableHere : manageable;
  const themeId = useSessionState((s) => s.themeId);
  const setThemeId = useSessionState((s) => s.setThemeId);
  const fonts = useSessionState((s) => s.fonts);
  const setFonts = useSessionState((s) => s.setFonts);
  const availableThemes = useSessionState(selectAvailableThemes);

  const [error, setError] = useState<string>();
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string>();
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  /*
    The package layer's own state. All four are about *files on a machine* and none of them touches
    the app-wide installed set above -- except at the one point `addPackage` records it, which is what
    keeps an added package from being installed, enabled and offered nowhere.
  */
  /** The source a confirmation is open for; `undefined` means no dialog. */
  const [pendingSource, setPendingSource] = useState<PluginInstallRequestMsg>();
  /**
   * What the registry said about that source, for a `registry` one. Set together with
   * `pendingSource` and cleared with it, because a name from one plugin's version document over
   * another plugin's source line would be the one thing this dialog must never do.
   */
  const [pendingDetails, setPendingDetails] = useState<PluginInstallDetails>();
  /** The inline URL prompt: `undefined` when closed, the draft (possibly empty) when open. */
  const [urlDraft, setUrlDraft] = useState<string>();
  /** A URL this page refused. Reported beside the box, because it never reached the daemon. */
  const [urlProblem, setUrlProblem] = useState<InstallUrlRefusal>();
  const [pendingDelete, setPendingDelete] = useState<DeleteTarget>();
  /** An install on the wire. Page-level rather than per-plugin: before the daemon answers there is no id. */
  const [adding, setAdding] = useState(false);
  const searchBox = useRef<HTMLInputElement>(null);
  const generation = useRef(0);

  const read = useCallback(() => {
    setBusyIds(new Set());
    /*
      And the package layer's own in-flight state, for `busyIds`' reason and one more.

      Both are cleared by the *generation* guard on the way out of `addPackage` / `deletePackage`, so
      an operation whose page has since changed machine deliberately leaves them alone -- which means
      nothing else would ever put them back, and the Add buttons would stay disabled for the life of
      the page behind an install nobody can report the end of. This is where they come back.

      A confirmation that is still open goes with them. `pendingSource` and `pendingDelete` carry no
      machine, and `addPackage` sends to whichever machine the page is showing *now*: a person who
      opened "Add from file…" for one machine, switched the header picker, and pressed Add would have
      sent that machine's local path to a different one -- against a dialog that named the first by
      name. Closing it is the honest answer; the source is one click away again.
    */
    setAdding(false);
    setPendingSource(undefined);
    setPendingDetails(undefined);
    setPendingDelete(undefined);
    setUrlDraft(undefined);
    setUrlProblem(undefined);
    if (!machineId || offline) return;
    const mine = ++generation.current;
    setError(undefined);
    void controller.readMachinePlugins(machineId).catch((reason: unknown) => {
      if (generation.current !== mine) return;
      setError(reason instanceof Error ? reason.message : String(reason));
    });
    // Asked alongside the roster so a service plugin's card can say whether it has a Node to run
    // on. The answer lands in the store (`setMachineNodeRuntime`), not here; a daemon that predates
    // the command answers nothing, and the card then says nothing about Node either.
    void controller.readMachineNode(machineId).catch(() => undefined);
  }, [controller, machineId, offline]);

  useEffect(() => {
    read();
    return () => {
      generation.current += 1;
    };
  }, [read]);

  /*
    The registry half of this page, and every rule about *when* it may speak.

    The client is memoised on the URL rather than on the store's identity, because a new client per
    render would restart every icon read below it. `registryClientForTests` is the seam the scenarios
    and the unit tests use; nothing in the app passes it, so the shipped page always builds its own
    from the setting.
  */
  const registryUrl = useSessionState((s) => s.registryUrl);
  const catalogSnapshot = useSessionState((s) => s.pluginCatalog);
  const catalogCheckedAt = useSessionState((s) => s.pluginCatalogCheckedAt);
  const setPluginCatalog = useSessionState((s) => s.setPluginCatalog);
  const setPluginUpdateCount = useSessionState((s) => s.setPluginUpdateCount);
  const registry: RegistryClient | undefined = useMemo(
    () => (registryClientForTests ?? (registryUrl === "" ? undefined : createRegistryClient(registryUrl))),
    [registryClientForTests, registryUrl],
  );
  /**
   * The version `engines.cadre` is matched against — **or `undefined`, which is often the honest
   * answer.**
   *
   * Nothing on the wire carries a daemon's version: `MachineInfo` has no such field, so for a
   * machine across a relay this client genuinely does not know, and `enginesAdmit` treats absence as
   * "no objection" rather than as an exclusion. That direction is chosen: the alternative hides a
   * release the remote daemon could have run, with a row saying it needs a newer CADRE than the one
   * it is about to be installed on.
   *
   * For **this** box there are two answers and the better one is asked for first. The local daemon
   * probe reports the running process's own `cadreVersion` (`daemon.info`), which is the real
   * subject of the question; `BUILD_VERSION` is the fallback, and a reasonable one because the app
   * bundles the `cadre` binary as a sidecar built from the same tree. The probe is inert outside a
   * `LocalDaemonProvider` — the web build, every scenario, every unit test — which is exactly when
   * the fallback applies. First raised as a blocker by an independent review.
   */
  const localDaemon = useLocalDaemonControls();
  const daemonVersion = isThisBox ? localDaemon.status?.info?.cadreVersion ?? BUILD_VERSION : undefined;

  const [catalogLoading, setCatalogLoading] = useState(false);
  /**
   * Which base this mount has already started a read for.
   *
   * The second half of the anti-storm rule, and the half `shouldCheckCatalog` cannot supply: the
   * predicate is a function of *landed* state, so between starting a request and its answer arriving
   * it still says yes. `StrictMode` — which this app really does mount under (`main.tsx`) —
   * double-invokes every effect, so without this the first open of the Store is two requests.
   * Raised by an independent review.
   *
   * A ref rather than state, because changing it must not re-render, and it is deliberately **not**
   * cleared on cleanup: clearing it is what would let StrictMode's second invocation through.
   */
  const catalogAsked = useRef<string>();

  /**
   * The catalog read, and the **only** place one is started.
   *
   * Two guards, and neither replaces the other. `shouldCheckCatalog` bounds the rate across mounts
   * and relaunches from state that is stored (see that function for the four cases); `catalogAsked`
   * bounds it *within* a mount, where nothing has landed yet.
   *
   * The read is **not** aborted on unmount, unlike the roster read above. Its answer is app-level
   * state — the snapshot every later open reuses and the badge the nav draws with the Store closed —
   * so a read that has already left is one whose result is wanted whether or not this page is still
   * on screen. Its ten-second deadline lives inside the client, so nothing here can hang.
   */
  useEffect(() => {
    if (registry === undefined) return;
    if (catalogAsked.current === registryUrl) return;
    if (!shouldCheckCatalog(catalogSnapshot, catalogCheckedAt, registryUrl, Date.now())) return;
    catalogAsked.current = registryUrl;
    setCatalogLoading(true);
    void registry.searchCatalog({}).then((result) => {
      setCatalogLoading(false);
      setPluginCatalog(result.ok
        ? { registryUrl, ok: true, entries: result.value.entries }
        : { registryUrl, ok: false, error: result.error });
    });
  }, [registry, catalogSnapshot, catalogCheckedAt, registryUrl, setPluginCatalog]);

  /*
    A roster that arrived by any route clears a failed read.

    Opening this page in a relay context before the pool has finished dialling is the case: the read
    on mount is refused at once (`no connection to <machine> yet`), and its message would otherwise
    stand as a full-page error over a catalog that works, because the background roster subscription
    -- which retries on the next store update -- populates the row seconds later without going
    through `read`. The roster's arrival is the evidence the failure is stale.
  */
  useEffect(() => {
    if (plugins !== undefined) setError(undefined);
  }, [plugins]);

  /** Whether the viewer may change this machine's roster right now, from the store's enforcing inputs. */
  function machineWritableNow(current: ReturnType<typeof store.getState>): boolean {
    if (!machineId) return false;
    return machineId === selectLocalMachineId(current)
      ? isWritable(machineAccessState(current.machineAccess.get(machineId), current.relayScoped, current.machineAccessStatus))
      : current.machineManage.has(machineId);
  }

  /** A plugin any machine has a say in: one with a contribution bound deeper than `app`. */
  function machineScoped(plugin: PluginState): boolean {
    return plugin.manifest.contributions.some((contribution) => contribution.kind !== "theme"
      && contributionScope(plugin.manifest, contribution.id)?.min !== "app");
  }

  /**
   * Turn one plugin on or off on this machine -- the per-machine layer, which the daemon enforces
   * under the caller's share role. A context, permission or liveness update can land between the
   * last paint and this event, so the enforcing inputs are re-read before a stale control can put a
   * command on the wire: the same context this page chose its machine in (another relay may list a
   * machine under the same id), the machine still known and online, and this viewer still allowed.
   */
  async function setEnabledOnMachine(pluginId: string, enabled: boolean): Promise<boolean> {
    if (!machineId) return false;
    const current = store.getState();
    const currentMachine = current.machines.get(machineId);
    const currentPlugin = currentMachine?.plugins?.find((plugin) => plugin.manifest.id === pluginId);
    if (
      current.active.contextId !== contextId
      || !currentMachine
      || currentMachine.online === false
      || !machineWritableNow(current)
      || !currentPlugin
      || currentPlugin.enabled === enabled
    ) return false;
    const mine = generation.current;
    setBusyIds((current) => new Set(current).add(pluginId));
    setError(undefined);
    try {
      await controller.setMachinePluginEnabled(machineId, pluginId, enabled);
      return true;
    } catch (reason) {
      if (generation.current === mine) setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      if (generation.current === mine) {
        setBusyIds((current) => {
          const next = new Set(current);
          next.delete(pluginId);
          return next;
        });
      }
    }
  }

  /**
   * Install or uninstall app-wide -- the layer that decides whether a plugin is offered anywhere
   * (spec §3, D5). Installing a machine-scoped plugin that is off on this machine also turns it on
   * here, when this viewer may, so one click yields a working plugin; the app layer is recorded
   * only once that write has landed, so nothing reads as installed before it is. Uninstalling
   * touches no machine: the daemon's bit stays as it was for the day the plugin is reinstalled.
   */
  async function setInstalled(plugin: PluginState, installed: boolean) {
    const pluginId = plugin.manifest.id;
    if (!installed) {
      store.getState().setPluginInstalled(pluginId, false);
      return;
    }
    const current = store.getState();
    const currentPlugin = machineId ? current.machines.get(machineId)?.plugins?.find((p) => p.manifest.id === pluginId) : undefined;
    const needsMachine = machineScoped(plugin) && currentPlugin !== undefined && !currentPlugin.enabled
      && current.machines.get(machineId ?? "")?.online !== false && machineWritableNow(current);
    if (needsMachine && !(await setEnabledOnMachine(pluginId, true))) return;
    if (store.getState().active.contextId !== contextId) return;
    store.getState().setPluginInstalled(pluginId, true);
  }

  /**
   * Put a package on this machine, and then make it *offerable*.
   *
   * The second half is the part that is easy to leave out and impossible to diagnose afterwards. The
   * daemon's install sets its own per-machine enable bit; whether a contribution is offered anywhere
   * is the **app-wide** record (`installedPlugins`, spec §3, D5), and nothing on the daemon side
   * writes that. An install that skipped it would leave the package installed, enabled, and offered
   * by no surface in the product -- which reads exactly like an install that silently failed.
   *
   * Which id to record is the daemon's own answer (`installed.pluginId`), not a guess: nobody in
   * this window has opened the archive, so only the machine that unpacked it knows which plugin was
   * inside. This used to be worked out by difference -- whatever the roster now held that it did not
   * before -- which was a heuristic standing in for a fact the daemon already had.
   *
   * It records that id **whatever the prior state was**, which is the part the difference could not
   * express. A record made by difference is an inference; a person clicking *Add from file…* or
   * *Add from URL…* is an explicit request for that package to be usable, and the answer to "was
   * this id already recorded" does not change what the click meant. The case that settles it:
   * sideloading a newer version of a **bundled** plugin the person had uninstalled app-wide. The id
   * was in the roster all along as the bundled copy, so no difference names it -- the package lands,
   * the machine bit is set, the newer version shadows the bundled one, and *nothing anywhere offers
   * it*. No visible change at all, which reads exactly like an install that silently failed.
   *
   * An *uninstall* is still the app layer's own verb and is untouched by this: the rule is about
   * what an explicit add means, not about an add outranking a later removal.
   */
  async function addPackage(source: PluginInstallRequestMsg) {
    // The context this page chose its machine in, re-read before the send rather than only after the
    // answer: another relay may list a machine under the same id, and a confirmation pressed after
    // the context moved would put a package on a different person's machine. `read` closes an open
    // confirmation on a machine change; this covers the change `read` cannot see.
    if (!machineId || store.getState().active.contextId !== contextId) return;
    setPendingSource(undefined);
    setPendingDetails(undefined);
    const mine = generation.current;
    setAdding(true);
    setError(undefined);
    try {
      const snapshot = await controller.installMachinePlugin(machineId, source);
      if (generation.current !== mine || store.getState().active.contextId !== contextId) return;
      // Absent only from a daemon that predates the field. Nothing is recorded then, rather than a
      // guess: the roster is the whole machine's, and the wrong id recorded here offers a plugin the
      // person did not add.
      if (snapshot.installed) store.getState().setPluginInstalled(snapshot.installed.pluginId, true);
    } catch (reason) {
      if (generation.current === mine) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (generation.current === mine) setAdding(false);
    }
  }

  /**
   * *Get* a catalog row, or *Update* an installed one. One function, because they are one command:
   * the same `registry` source, the same confirmation, the same install.
   *
   * The **version document is read first**, and that is not only so the dialog has a name and a
   * digest to show. It is the one check available before anything is fetched that the release being
   * offered really exists at that version — a catalog page can be a minute stale, and a row whose
   * version was yanked in between should say so here rather than as a daemon error after the
   * confirmation.
   *
   * Nothing installs from this: it opens the confirmation, and `addPackage` is what sends.
   */
  async function getFromRegistry(entry: PluginCatalogEntryMsg, version: string) {
    if (registry === undefined || !machineId || store.getState().active.contextId !== contextId) return;
    // The base this read is about, captured so the check after the await compares like with like.
    const base = registryUrl;
    const mine = generation.current;
    setBusyIds((current) => new Set(current).add(entry.id));
    setError(undefined);
    try {
      const result = await registry.readCatalogVersion(entry.id, version);
      if (generation.current !== mine) return;
      /*
        The Registry URL is a setting, and this read is not instant.

        `generation` covers unmount and a machine change; it says nothing about the *registry* being
        replaced while a version document was in flight. Without this check the old registry's answer
        would open a confirmation naming a base the user has since moved away from, and pressing Add
        would install from it. Raised by an independent review.
      */
      if (store.getState().registryUrl !== base) return;
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      /*
        The registry's own answer about the id it was asked for. A document naming another plugin (or
        another version) is one this page must not turn into a confirmation: the dialog would name
        one package and the daemon would fetch what it was asked for, which is exactly the pairing a
        confirmation exists to make impossible. The daemon checks this again on its side (plan 3
        task 10) -- twice, because neither end being wrong is the property, not either one.
      */
      if (result.value.id !== entry.id || result.value.version !== version
        // The *manifest* too, and not only the document's own two fields. They are what the daemon
        // reads and what the package becomes once it lands, so a document whose envelope agrees and
        // whose manifest does not is the same substitution wearing a different hat. Added by an
        // independent review; the daemon checks both halves as well (install.rs), which is the
        // point — neither end being wrong is the property.
        || result.value.manifest.id !== entry.id || result.value.manifest.version !== version) {
        setError(t("workspace.pluginStore.catalogMismatch", { plugin: entry.displayName }));
        return;
      }
      /*
        A yanked release is still *downloadable* by exact version — that is what keeps an existing
        install working (§4.3) — but it is withdrawn, and not offering a new one is the whole
        purpose of yanking it. The catalog list cannot know: it is fetched at most once a day, so
        the version it names may have been withdrawn since. This document is the first thing that
        says so, and it said so and was ignored. Raised by an independent review.
      */
      if (result.value.yanked) {
        setError(t("workspace.pluginStore.catalogYanked", { plugin: entry.displayName, version }));
        return;
      }
      /*
        And a release with no archive at all is nothing to confirm. The daemon refuses it after the
        confirmation, which is the wrong side of the dialog to learn it on.
      */
      if (result.value.assets.length === 0) {
        setError(t("workspace.pluginStore.catalogNoAsset", { plugin: entry.displayName, version }));
        return;
      }
      // Only for a release that ships one archive; see `PluginInstallDetails`.
      const only = result.value.assets.length === 1 ? result.value.assets[0] : undefined;
      setPendingDetails({
        name: entry.displayName,
        publisher: entry.publisher,
        version,
        ...(only === undefined ? {} : { sha256: only.sha256 }),
      });
      setPendingSource({ kind: "registry", registry: base, pluginId: entry.id, version });
    } finally {
      if (generation.current === mine) {
        setBusyIds((current) => {
          const next = new Set(current);
          next.delete(entry.id);
          return next;
        });
      }
    }
  }

  /**
   * Ask the host for an archive path and, if one came back, confirm it. Nothing here reads the file.
   *
   * The `catch` is load-bearing rather than defensive. `pickPluginArchive` resolves `null` for the
   * two ordinary "nothing to do" answers -- a dismissed dialog, a window with no host -- so a
   * *rejection* is the host itself failing to open a dialog, which is exactly the case a person needs
   * told: without this the promise rejects into `void`, the button does nothing at all, and the only
   * trace is an unhandled rejection in a console they do not have.
   */
  async function chooseArchive() {
    const mine = generation.current;
    try {
      const path = await pickPluginArchive();
      if (path !== null && generation.current === mine) setPendingSource({ kind: "path", path });
    } catch (reason) {
      if (generation.current === mine) setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  /** Validate the pasted URL and open the confirmation, or report inline and send nothing. */
  function submitUrl() {
    const parsed = parseInstallUrl(urlDraft ?? "");
    if (!parsed.ok) {
      setUrlProblem(parsed.reason);
      return;
    }
    setUrlDraft(undefined);
    setUrlProblem(undefined);
    setPendingSource({ kind: "url", url: parsed.url });
  }

  /**
   * Take a package off this machine. One call for all three buttons, because they are one command:
   * *Delete package*, *Revert to bundled* (the same delete, whose effect is that the bundled twin
   * loads again) and *Delete* on a *Not loaded* row.
   *
   * The daemon's refusals are shown rather than swallowed -- notably its "delete it by id instead"
   * for a directory `installed.json` still names, which is advice the reader can act on and which
   * would be invisible if this reported only that something went wrong.
   */
  async function deletePackage(target: DeleteTarget) {
    // Re-read for `addPackage`'s reason, and it matters more here: this one deletes.
    if (!machineId || store.getState().active.contextId !== contextId) return;
    setPendingDelete(undefined);
    const mine = generation.current;
    const busyKey = target.kind === "directory" ? target.directory : target.pluginId;
    setBusyIds((current) => new Set(current).add(busyKey));
    setError(undefined);
    try {
      await controller.uninstallMachinePlugin(
        machineId,
        target.kind === "directory" ? { directory: target.directory } : { pluginId: target.pluginId },
      );
    } catch (reason) {
      if (generation.current === mine) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (generation.current === mine) {
        setBusyIds((current) => {
          const next = new Set(current);
          next.delete(busyKey);
          return next;
        });
      }
    }
  }

  /**
   * Open an editor from the Store, standing wherever this page stands: with the active chat when it
   * lives on this page's machine, else on the machine alone -- and `openPlugin` fills in a project
   * from the active project's checkouts here, asking which when several could serve.
   */
  async function openEditor(plugin: PluginState, editor: Extract<Contribution, { kind: "editor" }>) {
    if (!machineId) return;
    const requestedFrom = getWorkspaceRoute();
    const mine = generation.current;
    setBusyIds((current) => new Set(current).add(plugin.manifest.id));
    setError(undefined);
    const action = { pluginId: plugin.manifest.id, contributionId: editor.id, title: editor.title };
    const known = activeSession?.machineId === machineId
      ? { machineId, workspacePath: activeSession.cwd || undefined, sessionId: activeSession.sessionId }
      : { machineId };
    try {
      const outcome = await openPlugin({ store }, action, known, {
        contextId,
        projects: projectTargets.filter((target) => target.machineId === machineId),
        // The reader left this page, or the chat this open was for is no longer the one in front of them.
        stillWanted: (state) => getWorkspaceRoute() === requestedFrom && (known.sessionId === undefined || state.activeSessionId === known.sessionId),
      });
      if (getWorkspaceRoute() !== requestedFrom) return;
      if (outcome === "opened") closeWorkspacePage();
      else if (typeof outcome === "object") setError(t(REFUSAL_KEYS[outcome.refused], { plugin: plugin.manifest.name }));
    } catch (reason) {
      if (getWorkspaceRoute() === requestedFrom) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (generation.current === mine) {
        setBusyIds((current) => {
          const next = new Set(current);
          next.delete(plugin.manifest.id);
          return next;
        });
      }
    }
  }

  /**
   * Make a theme contribution the window's theme. A local preference, not a daemon write, so it is
   * gated on neither `writable` nor `offline` -- only on the plugin being enabled, since a disabled
   * plugin's theme is not in `selectAvailableThemes` and choosing it would paint the fallback.
   *
   * This is the **one** place a theme's recommended fonts are applied. `store.fonts` is its own
   * preference with its own controls in Appearance; picking the theme there leaves them alone, and
   * pressing Apply here is the explicit "give me the whole look" that justifies rewriting them.
   */
  function applyTheme(theme: Theme) {
    setThemeId(theme.id);
    if (theme.fonts) setFonts({ ...fonts, ...theme.fonts });
  }

  /**
   * The theme a contribution would actually paint, or `undefined` when pressing Apply would be a
   * lie.
   *
   * Being enabled is not enough. `mergeThemes` lets a built-in win an id collision, so a
   * contribution whose id normalises onto one is silently *not* the theme that id resolves to --
   * selecting it would paint the built-in, take this plugin's fonts, and then label itself
   * "Applied". Asking the resolved list, and for a theme this plugin authored, is what makes the
   * button's claim true; it also covers a contribution the client's own schema refused.
   */
  function offeredTheme(plugin: PluginState, contribution: Extract<Contribution, { kind: "theme" }>): Theme | undefined {
    if (!isPluginInstalled(installedSet, plugin.manifest.id)) return undefined;
    const theme = pluginThemeOf(plugin.manifest.id, contribution);
    if (!theme) return undefined;
    return availableThemes.find((candidate) => candidate.id === theme.id && candidate.author === plugin.manifest.id)
      ? theme
      : undefined;
  }

  // Every plugin the daemon reports is a package it loaded from one of its two roots -- the bundled
  // packages this build ships and the ones a person installed (`crates/cadred/src/plugins/packages.rs`
  // reads both) -- so the roster *is* the catalog. An allowlist here once hid Desktop Pet from the
  // only page that can turn a plugin on. The directories it found and could *not* load are listed
  // apart, below the installed strip.
  const catalogPlugins = plugins ?? [];
  const selected = catalogPlugins.find((plugin) => plugin.manifest.id === selectedId);
  const isInstalled = (plugin: PluginState) => isPluginInstalled(installedSet, plugin.manifest.id);
  const installedPlugins = catalogPlugins.filter(isInstalled);
  // Orthogonal to the strip above it: that one lists what is *installed* (the app layer), this one
  // lists package directories the daemon found and could not load at all, so there is nothing to
  // install or enable. Provenance and enablement are different questions about the same package.
  const notLoaded = machine?.pluginsBroken ?? [];
  // Plugin ids the daemon says it is still installing. Absent on a daemon that predates installs,
  // which reads as none -- the same way `pluginsBroken` absent reads as nothing broken.
  const installingIds = new Set(machine?.pluginsInstalling ?? []);
  // A path names a file on the machine that reads it, so this is offered for the local box only, and
  // only where there is a host to open a native dialog.
  const canAddFile = canInstallFromFile(isThisBox, hasTauriBridge());

  // The filter offers only the kinds the catalog actually has, in a fixed order, so a build with
  // no theme plugin does not show a "Theme" pill that can only ever empty the list. A chosen kind
  // the current catalog lacks falls back to "all" rather than filtering everything out from a pill
  // that is no longer drawn.
  const kinds = KIND_ORDER.filter(
    (kind) => catalogPlugins.some((plugin) => plugin.manifest.contributions.some((c) => c.kind === kind)),
  );
  const activeKind: KindFilter = kindFilter !== "all" && kinds.includes(kindFilter) ? kindFilter : "all";
  const needle = query.trim().toLocaleLowerCase();

  /*
    The catalog, as this render sees it. A snapshot read from **another** registry counts as nothing
    known: the setting changed and the effect above is about to replace it, and offering *Get*
    against the previous registry's rows in the meantime would install from a base the user has
    moved away from.
  */
  const currentCatalog = catalogSnapshot?.registryUrl === registryUrl ? catalogSnapshot : undefined;
  const catalogEntries = currentCatalog?.ok === true ? currentCatalog.entries : [];
  /*
    Filtered **here**, not by asking the registry again with `?q=`.

    The search box is a keystroke stream; a request per keystroke is the loop the once-a-day rule
    exists to prevent, and it would put the catalog into a loading state on every character while a
    reader watched. One page is what a catalog of this size is, and the box already filters the
    machine's own list the same way.
  */
  const visibleCatalog = needle.length === 0
    ? catalogEntries
    : catalogEntries.filter((entry) => [entry.displayName, entry.id, entry.publisher, entry.description ?? ""]
      .join("\n").toLocaleLowerCase().includes(needle));
  const catalogState: CatalogState = registry === undefined
    ? { kind: "idle" }
    : catalogLoading
      ? { kind: "loading" }
      : currentCatalog === undefined
        ? { kind: "idle" }
        : currentCatalog.ok
          ? { kind: "ready", entries: visibleCatalog }
          : { kind: "failed", error: currentCatalog.error };

  /*
    Which installed packages the registry has something newer for -- and the count the workspace
    nav badges, which is why it is written to the store rather than kept here: the nav is drawn
    whether or not this page is mounted.

    **Nothing here installs.** `updatesFor` answers a question; a person pressing Update is what
    sends anything.
  */
  const updates = updatesFor(catalogPlugins, catalogEntries, daemonVersion);
  const updateFor = new Map<string, PluginUpdate>(updates.map((update) => [update.pluginId, update]));
  useEffect(() => {
    setPluginUpdateCount(updates.length);
  }, [updates.length, setPluginUpdateCount]);

  const visiblePlugins = catalogPlugins.filter((plugin) => {
    if (activeKind !== "all" && !plugin.manifest.contributions.some((c) => c.kind === activeKind)) return false;
    if (needle.length === 0) return true;
    const haystack = [
      plugin.manifest.name,
      plugin.manifest.id,
      plugin.manifest.description ?? "",
      ...plugin.manifest.contributions.map(contributionName),
      ...plugin.manifest.contributions.map((c) => t(KIND_KEYS[c.kind])),
    ].join("\n").toLocaleLowerCase();
    return haystack.includes(needle);
  });

  if (!machineId || !machine) {
    return <p className="p-6 text-sm text-muted-foreground">{t("workspace.pluginStore.noMachine")}</p>;
  }

  const machineName = machine.name || machineId;

  if (plugins === undefined && !offline && error === undefined) {
    return <p className="p-6 text-sm text-muted-foreground">{t("workspace.pluginStore.loading")}</p>;
  }

  if (plugins === undefined && error !== undefined) {
    return (
      <div className="grid justify-items-start gap-3 p-6 text-sm">
        <p role="alert" className="text-destructive">{t("workspace.pluginStore.loadFailed", { message: error })}</p>
        <Button size="sm" variant="outline" onClick={read}>{t("workspace.pluginStore.retry")}</Button>
      </div>
    );
  }

  if (plugins === undefined) {
    return <p className="p-6 text-sm text-muted-foreground">{t("workspace.pluginStore.offline", { machine: machineName })}</p>;
  }

  const editorOf = (plugin: PluginState) => plugin.manifest.contributions.find(
    (contribution): contribution is Extract<Contribution, { kind: "editor" }> => contribution.kind === "editor",
  );
  /** A service declares what runs it; only a Node service is short of anything when the machine has no Node. */
  const needsNode = (plugin: PluginState) =>
    nodeRuntime !== undefined
    && nodeRuntime.node === null
    && plugin.manifest.contributions.some((contribution) => contribution.kind === "service" && (contribution.runtime ?? "node") === "node");

  const actionButtons = (plugin: PluginState) => {
    const editor = editorOf(plugin);
    /*
      Two kinds of busy, and they must not be confused. `appBusy` is a command *this page* has in
      flight for the plugin -- the app-wide record, or the machine's enable bit -- and it is what
      renames the Install/Uninstall button to say so. `installingHere` is the daemon writing a
      package's files, which disables every action on the card (none of them can be honoured until
      the files are there) but must **not** relabel the app-layer button: an install in progress
      once read "Uninstalling…" because both were folded into one flag.
    */
    const installingHere = installingIds.has(plugin.manifest.id);
    const appBusy = busyIds.has(plugin.manifest.id);
    const update = updateFor.get(plugin.manifest.id);
    const busy = appBusy || installingHere;
    const installed = isInstalled(plugin);
    const pendingKey = installed
      ? "workspace.pluginStore.uninstalling"
      : "workspace.pluginStore.installing";
    const actionLabel = appBusy
      ? t(pendingKey)
      : t(installed ? "workspace.pluginStore.uninstall" : "workspace.pluginStore.install");
    const actionAria = appBusy
      ? t(
        installed ? "workspace.pluginStore.statusUninstalling" : "workspace.pluginStore.statusInstalling",
        { plugin: plugin.manifest.name },
      )
      : t(
        installed ? "workspace.pluginStore.uninstallAria" : "workspace.pluginStore.installAria",
        { plugin: plugin.manifest.name },
      );
    // The second layer, for a plugin a machine has a say in: on or off on *this* machine, once
    // installed. The daemon enforces it under the share role; the button only asks.
    const machineSwitch = installed && machineScoped(plugin) ? (
      <Button size="sm" variant={plugin.enabled ? "ghost" : "outline"} disabled={!writable || offline || busy}
        aria-pressed={plugin.enabled}
        aria-label={t(plugin.enabled ? "workspace.pluginStore.disableOnAria" : "workspace.pluginStore.enableOnAria", { plugin: plugin.manifest.name, machine: machineName })}
        onClick={() => void setEnabledOnMachine(plugin.manifest.id, !plugin.enabled)}>
        {t(plugin.enabled ? "workspace.pluginStore.enabledOn" : "workspace.pluginStore.disabledOn", { machine: machineName })}
      </Button>
    ) : null;
    // Offerable from where this page stands: with the active chat (session level), or for one of
    // the active project's checkouts on this machine (project level) -- the resolver asks which.
    const state = store.getState();
    const sessionMatches = activeSession?.machineId === machineId;
    const withChat = machineId !== undefined && sessionMatches && editor !== undefined && contributionOffered(plugin, editor.id, "session", state.installedPlugins)
      && contributionAvailability(state, { pluginId: plugin.manifest.id, contributionId: editor.id, title: editor.title },
        { machineId, workspacePath: activeSession.cwd || undefined, sessionId: activeSession.sessionId }) === undefined;
    const forProject = machineId !== undefined && editor !== undefined && contributionOffered(plugin, editor.id, "project", state.installedPlugins)
      && projectTargets.some((target) => target.machineId === machineId && contributionAvailability(state,
        { pluginId: plugin.manifest.id, contributionId: editor.id, title: editor.title }, { machineId, workspacePath: target.workspacePath }) === undefined);
    const canOpen = !busy && editor !== undefined && (withChat || forProject);
    /*
      The **package** layer, and the third control on a card: files on this machine, which is not the
      same question as either of the two above it.

      *Revert to bundled* and *Delete package* are one command (`uninstall { pluginId }`) under two
      names, because deleting the installed copy of an id this build also ships means the bundled twin
      loads again -- so `shadowed` decides which sentence is true, and it wins when both could be
      drawn. A `bundled` package offers neither: the daemon refuses to delete out of its own install
      tree. So does a roster with no `installed` at all, which is a daemon that predates packages and
      therefore cannot be asked.

      `shadowed` alone decides it, and **not** the app-wide `installed` flag: whether a plugin is
      offered anywhere has nothing to do with which files a delete would leave behind. Gating the
      revert branch on it put "Delete package" on a shadowed card whose plugin happened to be
      app-uninstalled, whose confirmation then omitted the one thing a reader needs to know -- that
      the bundled version comes back.
    */
    const packageAction = plugin.shadowed !== undefined
      ? { kind: "revert" as const, label: "workspace.pluginStore.packageRevert" as const, aria: "workspace.pluginStore.packageRevertAria" as const }
      : plugin.installed !== undefined && plugin.installed.source !== "bundled"
        ? { kind: "package" as const, label: "workspace.pluginStore.packageDelete" as const, aria: "workspace.pluginStore.packageDeleteAria" as const }
        : undefined;
    return (
      <>
        {installingHere ? (
          <span
            role="status"
            aria-label={t("workspace.pluginStore.packageAddingAria", { plugin: plugin.manifest.name, machine: machineName })}
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
            {t("workspace.pluginStore.packageAdding")}
          </span>
        ) : null}
        {canOpen ? (
          <Button size="sm" aria-label={t("workspace.pluginStore.openAria", { plugin: plugin.manifest.name })}
            onClick={() => void openEditor(plugin, editor)}>
            {t("workspace.pluginStore.open")}
          </Button>
        ) : null}
        {/*
          The registry has a newer version this daemon can run. The same `registry` install path a
          catalog row's *Get* takes, confirmation and all -- an update replaces software that is
          running, so it is not a quieter operation than an install and must not have a quieter
          dialog. Gated on the same writes as the package buttons below it.
        */}
        {update ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!writable || offline || busy}
            aria-label={t("workspace.pluginStore.catalogUpdateAria", { plugin: plugin.manifest.name, version: update.to })}
            onClick={() => void getFromRegistry(update.entry, update.to)}
          >
            {t("workspace.pluginStore.catalogUpdate", { version: update.to })}
          </Button>
        ) : null}
        {machineSwitch}
        <Button
          size="sm"
          variant={installed ? "ghost" : "outline"}
          disabled={busy}
          aria-label={actionAria}
          aria-busy={busy}
          onClick={() => void setInstalled(plugin, !installed)}
        >
          {actionLabel}
        </Button>
        {packageAction ? (
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            disabled={!writable || offline || busy}
            aria-label={t(packageAction.aria, { plugin: plugin.manifest.name })}
            onClick={() => setPendingDelete({ kind: packageAction.kind, pluginId: plugin.manifest.id, pluginName: plugin.manifest.name })}
          >
            {t(packageAction.label)}
          </Button>
        ) : null}
      </>
    );
  };

  const statusText = (plugin: PluginState) => t(
    busyIds.has(plugin.manifest.id)
      ? isInstalled(plugin)
        ? "workspace.pluginStore.statusUninstalling"
        : "workspace.pluginStore.statusInstalling"
      : isInstalled(plugin)
        ? "workspace.pluginStore.statusInstalled"
        : "workspace.pluginStore.statusNotInstalled",
    { plugin: plugin.manifest.name },
  );

  return (
    <div className="scrollbar-monaco h-full overflow-y-auto px-4 py-6 sm:px-8 sm:py-8">
      <div className="mx-auto grid max-w-4xl gap-7">
        <header className="grid gap-1">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-2xl font-semibold tracking-tight">{t("workspace.pluginStore.title")}</h2>
            {offline ? (
              <span className="rounded-full bg-accent px-2 py-0.5 text-xs text-muted-foreground">
                {t("workspace.pluginStore.offlineBadge")}
              </span>
            ) : null}
          </div>
          <p className="text-sm text-muted-foreground">{t("workspace.pluginStore.lead", { machine: machineName })}</p>
          {/* Several machines in this context: say which one this page is about, and let the reader
              change it. One machine needs no picker -- the lead already names it. */}
          {machineIds.length > 1 ? (
            <div className="flex items-center gap-2 pt-1">
              <span className="text-xs text-muted-foreground">{t("workspace.pluginStore.machinePicker")}</span>
              <Select value={machineId} onValueChange={(next) => setChosenMachineId(next)}>
                <SelectTrigger aria-label={t("workspace.pluginStore.machinePickerAria")} className="h-8 w-56"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {machineIds.map((id) => (
                    <SelectItem key={id} value={id}>{machineRows.get(id)?.name || id}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {offline ? <p className="text-xs text-muted-foreground">{t("workspace.pluginStore.offline", { machine: machineName })}</p> : null}
          {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
        </header>

        <div className="grid gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-56 flex-1">
              <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input
                ref={searchBox}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("workspace.pluginStore.searchPlaceholder")}
                aria-label={t("workspace.pluginStore.searchPlaceholder")}
                className="h-11 rounded-full pl-11 pr-4 text-sm"
              />
            </div>
            {/* Drawn only where a picked path would mean something: the local box, in a window with a
                host to open a native dialog. See `canInstallFromFile`. */}
            {canAddFile ? (
              <Button
                size="sm"
                variant="outline"
                disabled={!writable || offline || adding}
                aria-label={t("workspace.pluginStore.packageAddFromFileAria")}
                onClick={() => void chooseArchive()}
              >
                {t("workspace.pluginStore.packageAddFromFile")}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              disabled={!writable || offline || adding}
              aria-label={t("workspace.pluginStore.packageAddFromUrlAria")}
              onClick={() => { setUrlDraft(""); setUrlProblem(undefined); }}
            >
              {t("workspace.pluginStore.packageAddFromUrl")}
            </Button>
          </div>
          {/* The inline prompt, and the inline refusal: a URL this page cannot accept never reaches
              the daemon, so its reason belongs beside the box rather than on the page's error line. */}
          {urlDraft !== undefined ? (
            <form
              className="grid gap-1.5 rounded-xl border border-border bg-card p-3"
              onSubmit={(event) => { event.preventDefault(); submitUrl(); }}
            >
              <label className="text-xs font-medium" htmlFor="plugin-store-package-url">
                {t("workspace.pluginStore.packageUrlLabel")}
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  id="plugin-store-package-url"
                  className="h-8 min-w-56 flex-1 text-xs"
                  value={urlDraft}
                  placeholder={t("workspace.pluginStore.packageUrlPlaceholder")}
                  onChange={(event) => { setUrlDraft(event.target.value); setUrlProblem(undefined); }}
                />
                <Button type="submit" size="sm">{t("workspace.pluginStore.packageUrlSubmit")}</Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => { setUrlDraft(undefined); setUrlProblem(undefined); }}
                >
                  {t("workspace.pluginStore.packageUrlCancel")}
                </Button>
              </div>
              {urlProblem ? (
                <p role="alert" className="text-xs text-destructive">{t(URL_REFUSAL_KEYS[urlProblem])}</p>
              ) : null}
            </form>
          ) : null}
        </div>

        <section aria-labelledby="plugin-store-installed" className="grid gap-4">
          <SectionHeading
            id="plugin-store-installed"
            title={t("workspace.pluginStore.installedSection")}
            aside={installedPlugins.length > 0
              ? t("workspace.pluginStore.installedCount", { count: installedPlugins.length })
              : undefined}
          />
          {installedPlugins.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border px-4 py-5 text-center text-sm text-muted-foreground">
              {t("workspace.pluginStore.installedNone")}
            </p>
          ) : (
            <ul className="flex flex-wrap gap-2">
              {installedPlugins.map((plugin) => (
                <li key={plugin.manifest.id}>
                  <button
                    type="button"
                    title={plugin.manifest.name}
                    aria-label={t("workspace.pluginStore.installedTileAria", { plugin: plugin.manifest.name })}
                    className={cn("flex h-full w-28 flex-col items-center gap-2 rounded-xl px-2 py-2 text-center transition-colors hover:bg-accent", FOCUS_RING)}
                    onClick={() => setSelectedId(plugin.manifest.id)}
                  >
                    <PluginIcon machineId={machineId} plugin={plugin} className="h-12 w-12" />
                    <span className="w-full text-xs font-medium leading-snug [overflow-wrap:anywhere]">{plugin.manifest.name}</span>
                    <SourceBadge plugin={plugin} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/*
          What the daemon found and refused. Directory and reason verbatim, in monospace, because
          both are the daemon's own words about one package -- a paraphrase would cost the reader the
          exact file name in the reason. The directory is **root-relative** (`<id>/<version>`, or a
          bundled package's own directory name), never the machine's absolute path: the daemon does
          not send one, because a roster is readable by a collaborator who has no business knowing
          the owner's user name or checkout layout. It is also exactly what
          `machine.plugins.uninstall` takes as its `directory`, which is how the Delete on each row
          removes one.
        */}
        {notLoaded.length > 0 ? (
          <section aria-labelledby="plugin-store-not-loaded" className="grid gap-4">
            <SectionHeading
              id="plugin-store-not-loaded"
              title={t("workspace.pluginStore.notLoaded")}
              aside={t("workspace.pluginStore.notLoadedLead", { machine: machineName })}
            />
            <ul className="grid gap-2">
              {notLoaded.map((entry) => (
                <li key={entry.directory} className="grid gap-1 rounded-xl border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs">
                  <code className="break-all font-mono font-medium">{entry.directory}</code>
                  <code className="break-words font-mono text-muted-foreground">{entry.reason}</code>
                  {/* Removed by *directory*, because a package the daemon could not read has no id to
                      name it by. The daemon refuses a directory `installed.json` still names, telling
                      the reader to delete by id instead -- a refusal this page shows rather than
                      swallows, since it is advice they can act on. */}
                  <div className="pt-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2.5 text-xs text-destructive hover:text-destructive"
                      disabled={!writable || offline || busyIds.has(entry.directory)}
                      aria-label={t("workspace.pluginStore.packageDeleteDirectoryAria", { directory: entry.directory })}
                      onClick={() => setPendingDelete({ kind: "directory", directory: entry.directory })}
                    >
                      {t("workspace.pluginStore.packageDeleteDirectory")}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section aria-labelledby="plugin-store-catalog" className="grid gap-4">
          {kinds.length > 1 ? (
            <div role="group" aria-label={t("workspace.pluginStore.filterAria")} className="flex flex-wrap gap-1">
              {(["all", ...kinds] as const).map((kind) => {
                const active = activeKind === kind;
                return (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={active}
                    className={cn(
                      "rounded-lg px-3 py-1.5 text-sm transition-colors",
                      FOCUS_RING,
                      active ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                    )}
                    onClick={() => setKindFilter(kind)}
                  >
                    {kind === "all" ? t("workspace.pluginStore.filterAll") : t(KIND_KEYS[kind])}
                  </button>
                );
              })}
            </div>
          ) : null}

          <SectionHeading
            id="plugin-store-catalog"
            title={t("workspace.pluginStore.catalogSection")}
            aside={t("workspace.pluginStore.catalogCount", { count: catalogPlugins.length })}
          />

          {catalogPlugins.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("workspace.pluginStore.empty")}</p>
          ) : visiblePlugins.length === 0 ? (
            <div className="grid justify-items-center gap-2 py-8 text-center">
              {/* A live region: the rows and their per-plugin statuses just unmounted, so this is the
                  one thing left that can tell a screen reader the list went to zero. */}
              <p role="status" className="text-sm text-muted-foreground">
                {needle.length > 0
                  ? t("workspace.pluginStore.noMatches", { query: query.trim() })
                  : t("workspace.pluginStore.noMatchesKind")}
              </p>
              {/* Clearing unmounts this button, so the caret is handed to the search box rather than
                  dropped on the document. */}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setQuery("");
                  setKindFilter("all");
                  searchBox.current?.focus();
                }}
              >
                {t("workspace.pluginStore.clearFilters")}
              </Button>
            </div>
          ) : (
            <ul className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,22rem),1fr))]" aria-label={t("workspace.page.pluginsTitle")}>
              {visiblePlugins.map((plugin) => {
                const availability = offline
                  ? t("workspace.pluginStore.offlineBadge")
                  : !writable
                    ? t("workspace.pluginStore.unavailable")
                    : undefined;
                return (
                  <li key={plugin.manifest.id} className="flex min-w-0 flex-col gap-4 rounded-2xl border border-border/60 bg-card p-4">
                    <span className="sr-only" role="status" aria-live="polite">{statusText(plugin)}</span>
                    <button
                      type="button"
                      className={cn("flex min-w-0 items-start gap-3 rounded-lg text-left", FOCUS_RING)}
                      aria-label={t("workspace.pluginStore.details", { plugin: plugin.manifest.name })}
                      onClick={() => setSelectedId(plugin.manifest.id)}
                    >
                      <PluginIcon machineId={machineId} plugin={plugin} className="h-12 w-12" />
                      <span className="min-w-0 flex-1">
                        <span className="block text-base font-semibold leading-snug [overflow-wrap:anywhere]">{plugin.manifest.name}</span>
                        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                          {isInstalled(plugin) ? (
                            <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                              <Check className="h-3 w-3" aria-hidden />
                              <span>{t("workspace.pluginStore.installed")}</span>
                            </span>
                          ) : null}
                          <SourceBadge plugin={plugin} />
                          {availability ? (
                            <span className="shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-[10px] text-muted-foreground">{availability}</span>
                          ) : null}
                        </span>
                        {/* Its own line, not a badge beside the name: the name row is already the
                            first thing to give way, and a notice that costs the plugin its name is
                            a notice about the wrong thing. */}
                        {needsNode(plugin) ? (
                          <span
                            role="note"
                            aria-label={t("workspace.pluginStore.needsNodeAria", { plugin: plugin.manifest.name })}
                            className="mt-0.5 block text-[10px] text-destructive"
                          >
                            {t("workspace.pluginStore.needsNode")}
                          </span>
                        ) : null}
                        {plugin.manifest.description ? (
                          <span className="mt-2 block text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{plugin.manifest.description}</span>
                        ) : null}
                      </span>
                    </button>
                    <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-border/50 pt-3">
                      {needsNode(plugin) ? (
                        <Button
                          size="sm"
                          variant="outline"
                          aria-label={t("workspace.pluginStore.setUpNodeAria")}
                          // Where the runtime is configured: the machine's own Node.js page, for
                          // this box as for any other (design 2026-09-07 §D5).
                          onClick={() => openMachineSettings({ machineId, machineName, section: "node" })}
                        >
                          {t("workspace.pluginStore.setUpNode")}
                        </Button>
                      ) : null}
                      {actionButtons(plugin)}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/*
          The registry's catalog, last, because it is the only list on this page that is not a fact
          about the machine: everything above is what the daemon has, this is what a service the
          user configured says it could have. It is also the only one that can be *missing*, and
          putting it here means a registry that is down costs a quiet line at the bottom rather than
          anything the reader came for.
        */}
        <PluginCatalogList
          state={catalogState}
          client={registry}
          daemonVersion={daemonVersion}
          installed={catalogPlugins}
          busyIds={busyIds}
          disabled={!writable || offline || adding}
          query={query}
          onGet={(entry) => void getFromRegistry(entry, entry.latest.version)}
        />
      </div>

      {/* Every add goes through this, file and URL alike: one place says what installing a package
          grants, so there is no second route that could stop saying it. */}
      {pendingSource ? (
        <PluginInstallDialog
          source={pendingSource}
          machineName={machineName}
          {...(pendingDetails === undefined ? {} : { details: pendingDetails })}
          onConfirm={(source) => void addPackage(source)}
          onCancel={() => { setPendingSource(undefined); setPendingDetails(undefined); }}
        />
      ) : null}

      {/* And every delete goes through this one. Three sentences, one command -- see `DeleteTarget`. */}
      <Dialog open={pendingDelete !== undefined} onOpenChange={(open) => { if (!open) setPendingDelete(undefined); }}>
        {pendingDelete ? (
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>
                {t(pendingDelete.kind === "revert" ? "workspace.pluginStore.packageRevertTitle" : "workspace.pluginStore.packageDeleteTitle")}
              </DialogTitle>
              <DialogDescription>
                {pendingDelete.kind === "directory"
                  ? t("workspace.pluginStore.packageDeleteDirectoryBody", { directory: pendingDelete.directory, machine: machineName })
                  : t(
                    pendingDelete.kind === "revert" ? "workspace.pluginStore.packageRevertBody" : "workspace.pluginStore.packageDeleteBody",
                    { plugin: pendingDelete.pluginName, machine: machineName },
                  )}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button size="sm" variant="outline" onClick={() => setPendingDelete(undefined)}>
                {t("workspace.pluginStore.packageDeleteCancel")}
              </Button>
              <Button size="sm" variant="destructive" onClick={() => void deletePackage(pendingDelete)}>
                {t("workspace.pluginStore.packageDeleteConfirm")}
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>

      <Dialog open={selected !== undefined} onOpenChange={(open) => { if (!open) setSelectedId(undefined); }}>
        {selected ? (
          <DialogContent className="left-auto right-0 top-0 h-dvh max-h-none w-full max-w-md translate-x-0 translate-y-0 content-start gap-0 overflow-y-auto rounded-none p-0 sm:rounded-l-lg sm:rounded-r-none">
            <DialogHeader className="border-b border-border p-5 pr-12 text-left">
              <PluginIcon machineId={machineId} plugin={selected} className="mb-3 h-14 w-14" />
              <DialogTitle>{selected.manifest.name}</DialogTitle>
              <DialogDescription>{selected.manifest.description}</DialogDescription>
              <div className="flex flex-wrap gap-1.5 pt-2 text-xs">
                <span className="rounded-full bg-accent px-2 py-1">{t("workspace.pluginStore.official")}</span>
                {selected.enabled ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-accent px-2 py-1">
                    <Check className="h-3 w-3" aria-hidden />{t("workspace.pluginStore.installed")}
                  </span>
                ) : null}
                <span className="rounded-full bg-accent px-2 py-1">
                  {t("workspace.pluginStore.version", { version: selected.manifest.version })}
                </span>
              </div>
            </DialogHeader>

            <div className="grid gap-5 p-5">
              <section aria-labelledby="plugin-store-permissions">
                <h3 id="plugin-store-permissions" className="flex items-center gap-2 text-sm font-medium">
                  <ShieldCheck className="h-4 w-4 text-muted-foreground" aria-hidden />
                  {t("workspace.pluginStore.permissions")}
                </h3>
                {selected.manifest.permissions.length === 0 ? (
                  <p className="mt-2 text-xs text-muted-foreground">{t("workspace.pluginStore.permissionsNone")}</p>
                ) : (
                  <ul className="mt-2 flex flex-wrap gap-1.5">
                    {selected.manifest.permissions.map((permission) => (
                      <li key={permission} className="rounded bg-accent px-2 py-1 text-xs text-muted-foreground">
                        {t(PERMISSION_KEYS[permission])}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {(selected.manifest.settings?.length ?? 0) > 0 ? (
                <PluginSettingsForm machineId={machineId} plugin={selected} writable={writable && !offline} />
              ) : null}

              <section aria-labelledby="plugin-store-contributions">
                <h3 id="plugin-store-contributions" className="text-sm font-medium">{t("workspace.pluginStore.contributions")}</h3>
                <ul className="mt-2 grid gap-2">
                  {selected.manifest.contributions.map((contribution) => {
                    const theme = contribution.kind === "theme" ? offeredTheme(selected, contribution) : undefined;
                    const applied = theme !== undefined && themeId === theme.id;
                    return (
                      <li key={contribution.id} className="flex items-center justify-between gap-3 rounded-md bg-accent px-3 py-2 text-xs">
                        <span className="min-w-0 truncate">{contributionName(contribution)}</span>
                        <span className="flex shrink-0 items-center gap-2">
                          <span className="text-muted-foreground">{t(KIND_KEYS[contribution.kind])}</span>
                          {theme ? (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2.5 text-xs"
                              disabled={applied}
                              aria-label={t("workspace.pluginStore.applyThemeAria", { theme: theme.name })}
                              onClick={() => applyTheme(theme)}
                            >
                              {t(applied ? "workspace.pluginStore.themeApplied" : "workspace.pluginStore.applyTheme")}
                            </Button>
                          ) : null}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </section>

              {selected.enabled
                && editorOf(selected) !== undefined
                && activeSession?.machineId !== machineId ? (
                  <p className="text-xs text-muted-foreground">{t("workspace.pluginStore.openHint", { machine: machineName })}</p>
                ) : null}
            </div>

            <DialogFooter className={cn("mt-auto border-t border-border p-5", selected.enabled && "justify-between")}>
              {actionButtons(selected)}
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </div>
  );
}
