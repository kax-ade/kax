import { bundledPluginManifests } from "../../workbench/pluginFrames.js";
import { usePlatform } from "../../platform/context.js";
import { loopbackTokenSource } from "../../daemon/loopbackToken.js";
import { createLocalPluginController, routePluginControllerByMachine } from "./localPluginController.js";
import { routePluginAssetsForMachine } from "../../workbench/pluginAssets.js";
import { isWritable, machineAccessState, useMachineManageable, useMachineWritable } from "../MachinePermissionIcon.js";
import type { Controller } from "../../store/controller.js";
import { usePluginWidgetPrefs } from "../PluginWidgetLayer.js";
import { setPluginWidgetHidden } from "../../workbench/pluginWidgets.js";
import { PluginIcon } from "../pluginIcon.js";
import { useChatListModel } from "../use-chat-list.js";
import { pluginProjectTargets } from "../PluginSidebar.js";
import { contributionOffered, contributionScope, isPluginInstalled } from "../../workbench/pluginScope.js";
import { contributionAvailability, openPlugin, type PluginUnavailableReason } from "../openPlugin.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  CircleCheck,
  Loader2,
  Search,
  Settings2,
  ShieldCheck,
} from "lucide-react";
import type {
  MachinePluginStateMsg,
  PluginCatalogEntryMsg,
  PluginInstallRequestMsg,
  PluginPermission,
  PluginSettingFieldMsg,
  PluginUnreadableReasonMsg,
} from "@cadre/protocol";
import { PLUGIN_UNREADABLE_REASONS } from "@cadre/protocol";
import { AppProvider, useController, useSessionState, useStoreApi } from "../../react/context.js";
import { selectLocalMachineId } from "../../store/context.js";
import { useLocale, useT, type MessageKey } from "../../i18n/index.js";
import { Input } from "../ui/input.js";
import { FOCUS_RING } from "../ui/focus.js";
import { cn } from "../../lib/utils.js";
import { pluginThemeOf } from "../../theme/pluginThemes.js";
import { selectAvailableThemes } from "../../theme/availableThemes.js";
import type { Theme } from "../../theme/schema.js";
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
import { closeWorkspacePage, getWorkspaceDialog, openMachineSettings } from "./route.js";
import { prefillDetected } from "./pluginSettingDetected.js";
import { PAGE_TITLE, SECTION_LABEL, EYEBROW } from "../ui/typography.js";
import { PERMISSION_KEYS, PluginInstallDialog, type PluginInstallDetails } from "./PluginInstallDialog.js";
import { isOfficialCatalogEntry, PluginCatalogList, type CatalogState } from "./PluginCatalogList.js";
import { CORE_PLUGIN_IDS } from "../../plugins/corePlugins.js";
import { canInstallFromFile, parseInstallUrl, type InstallUrlRefusal } from "./pluginInstallSources.js";
import { pickPluginArchive } from "../../tauri/pluginArchive.js";
import { hasTauriBridge } from "../../store/credentials.js";
import { createRegistryClient, type RegistryClient } from "../../plugins/registryClient.js";
import { shouldCheckCatalog } from "../../plugins/catalogCheck.js";
import { updatesFor, type PluginUpdate } from "../../plugins/pluginUpdates.js";
import { BUILD_VERSION } from "../../platform/buildVersion.js";
import { useLocalDaemonControls } from "../../daemon/context.js";

type PluginState = MachinePluginStateMsg;
/** Two permission lists as sets: order and duplicates are not a difference (the daemon's rule too). */
function sameSet(a: readonly string[], b: readonly string[] | undefined): boolean {
  if (b === undefined) return false;
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((value) => right.has(value));
}
const appOnly = (plugin: PluginState) => plugin.manifest.contributions.every((item) => item.kind === "theme" || contributionScope(plugin.manifest, item.id)?.min === "app");
const APP_CATALOG: readonly PluginState[] = bundledPluginManifests().map((manifest) => ({ manifest, enabled: false })).filter(appOnly);
const OFFICIAL_PLUGIN_IDS = new Set([...bundledPluginManifests().map((manifest) => manifest.id), ...CORE_PLUGIN_IDS]);
type PluginAction = "install" | "uninstall" | "enable" | "disable";
type Contribution = PluginState["manifest"]["contributions"][number];

/**
 * The two contribution kinds that open a right-panel tab through the same resolver: an `editor` and
 * a `panelView`. Everything the Store does with one -- whether it may be offered, which anchor to
 * open it at, what its label is -- applies to the other, because the tab is the same tab.
 */
type TabContribution = Extract<Contribution, { kind: "editor" | "panelView" }>;
const isTabContribution = (contribution: Contribution): contribution is TabContribution =>
  contribution.kind === "editor" || contribution.kind === "panelView";

const KIND_KEYS: Record<Contribution["kind"], MessageKey> = {
  editor: "workspace.pluginStore.kindEditor",
  panelView: "workspace.pluginStore.kindPanelView",
  panelSection: "workspace.pluginStore.kindPanelSection",
  widget: "workspace.pluginStore.kindWidget",
  theme: "workspace.pluginStore.kindTheme",
  service: "workspace.pluginStore.kindService",
  extensionPoint: "workspace.pluginStore.kindExtensionPoint",
  extension: "workspace.pluginStore.kindExtension",
  agentProvider: "workspace.pluginStore.kindAgentProvider",
};

/** Why the Store could not open a plugin, in the reader's words. */
const REFUSAL_KEYS = {
  "not-installed": "workspace.pluginStore.refusedNotInstalled",
  "disabled-on-machine": "workspace.pluginStore.refusedDisabled",
  "machine-offline": "workspace.pluginStore.refusedOffline",
  "machine-unknown": "workspace.pluginStore.refusedOffline",
  "level-out-of-range": "workspace.pluginStore.refusedNoProject",
  "no-frame-bundle": "workspace.pluginStore.refusedNoBundle",
  "daemon-too-old": "workspace.pluginStore.refusedOutdated",
} as const satisfies Record<PluginUnavailableReason, MessageKey>;


/**
 * Why a package could not be read, in the reader's words.
 *
 * **The category and not the reason, for the entries this client refused.** A `pluginsUnreadable`
 * entry has no producer-authored sentence to show: the document it would have come from is the one
 * that failed to parse, and the client is not going to invent prose about a file it never read.
 *
 * Keyed off `PLUGIN_UNREADABLE_REASONS`, so adding a member on this side is a compile error until
 * it has a string, and **looked up with a fallback to `other`** -- the set is *open* on the wire, so
 * a newer daemon's category is a word this build has never seen and the honest answer for it is the
 * same sentence as for `other`. A `satisfies` on a plain `Record<...>` cannot express that, which is
 * why the build check and the runtime lookup are two statements here.
 */
const UNREADABLE_KEYS = {
  "unknown-contribution": "workspace.pluginStore.unreadableUnknownContribution",
  "malformed-manifest": "workspace.pluginStore.unreadableMalformedManifest",
  "missing-file": "workspace.pluginStore.unreadableMissingFile",
  "incompatible-engines": "workspace.pluginStore.unreadableIncompatibleEngines",
  other: "workspace.pluginStore.unreadableOther",
} as const satisfies Record<(typeof PLUGIN_UNREADABLE_REASONS)[number], MessageKey>;

/**
 * The sentence for a category, degrading one this build does not know to `other`'s.
 *
 * **Own properties only.** The category is a string a peer chose, and a plain-object lookup also
 * reads the prototype: `toString` would resolve to `Object.prototype.toString`, which the
 * translator then throws on mid-render, and `__proto__` would render as `[object Object]`. Both are
 * members the open enum admits, so the check has to be here rather than at the schema.
 */
function unreadableKey(reason: PluginUnreadableReasonMsg): MessageKey {
  return Object.hasOwn(UNREADABLE_KEYS, reason)
    ? UNREADABLE_KEYS[reason as keyof typeof UNREADABLE_KEYS]
    : UNREADABLE_KEYS.other;
}

function contributionName(contribution: Contribution): string {
  if (contribution.kind === "extensionPoint" || contribution.kind === "extension") return contribution.title ?? contribution.id;
  // Use the name of the program the user installs.
  if (contribution.kind === "agentProvider") return contribution.provider.productName;
  return "title" in contribution ? contribution.title : contribution.name;
}

/**
 * The provenance badge a card wears, or `undefined` for none.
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
    <span data-testid="plugin-source-badge" className="mt-1 mr-1 inline-flex rounded-full bg-accent px-1.5 py-0.5 text-2xs text-muted-foreground">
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
  // What the daemon found on its machine per setting, and which boxes it filled in unsaved (#1384).
  const [detected, setDetected] = useState<Readonly<Record<string, readonly string[]>>>({});
  const [filled, setFilled] = useState<ReadonlySet<string>>(() => new Set());
  const generation = useRef(0);
  const fieldsRef = useRef(fields);
  fieldsRef.current = fields;

  const loadConfig = useCallback(() => {
    const mine = ++generation.current;
    setPhase("loading");
    setMessage(undefined);
    controller.readPluginConfig(machineId, pluginId).then(
      (snapshot) => {
        if (generation.current !== mine) return;
        const prefilled = prefillDetected(fieldsRef.current, snapshot.values, snapshot.detected);
        setValues(prefilled.values);
        setFilled(prefilled.filled);
        setDetected(snapshot.detected ?? {});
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
  }, [controller, machineId, pluginId]);

  useEffect(() => {
    loadConfig();
    return () => {
      generation.current += 1;
    };
  }, [loadConfig]);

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
      setFilled(new Set());
      if (snapshot.detected !== undefined) setDetected(snapshot.detected);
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
            <SelectTrigger id={id} size="sm" className="w-full">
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
            className="h-8 text-xs md:text-xs"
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
    /*
      What the daemon found for this setting (#1384): one install already fills an empty box, so the
      choices are listed only when there is something to choose -- several, or one that is not what
      the box says.
    */
    const found = detected[field.key] ?? [];
    const current = values[field.key] ?? "";
    const choices = found.length > 1 || (found.length === 1 && found[0] !== current) ? found : [];
    const choose = (value: string) => {
      setValues((existing) => ({ ...existing, [field.key]: value }));
      setFilled((existing) => { const next = new Set(existing); next.delete(field.key); return next; });
    };
    return (
      <div key={field.key} className="grid gap-1 text-xs">
        <label className="font-medium" htmlFor={id}>{label}</label>
        <Input
          id={id}
          className="h-8 text-xs md:text-xs"
          value={current}
          placeholder={field.placeholder}
          disabled={disabled}
          onChange={(event) => choose(event.target.value)}
        />
        {filled.has(field.key) ? (
          <span className="text-muted-foreground" data-testid={`plugin-setting-detected-filled-${field.key}`}>
            {t("workspace.pluginStore.detectedFilled")}
          </span>
        ) : null}
        {choices.length > 0 ? (
          <div className="grid gap-1" role="group" aria-label={t("workspace.pluginStore.detectedChoose")} data-testid={`plugin-setting-detected-${field.key}`}>
            <span className="text-muted-foreground">{t("workspace.pluginStore.detectedChoose")}</span>
            {choices.map((path) => (
              <Button
                key={path}
                type="button"
                variant="outline"
                size="sm"
                aria-pressed={path === current}
                disabled={disabled}
                className={cn("h-auto min-h-7 justify-start whitespace-normal py-1 text-left font-mono text-xs [overflow-wrap:anywhere]", path === current && "border-primary")}
                onClick={() => choose(path)}
              >
                {path}
              </Button>
            ))}
          </div>
        ) : null}
        {description ? <span className="text-muted-foreground">{description}</span> : null}
      </div>
    );
  };

  return (
    <section aria-labelledby="plugin-store-settings">
      <h3 id="plugin-store-settings" className={`${EYEBROW} flex items-center gap-2`}>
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
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" size="sm" disabled={disabled} className="shrink-0">
            {phase === "saving" ? t("workspace.pluginStore.settingsSaving") : t("workspace.pluginStore.settingsSave")}
          </Button>
          {phase === "readFailed" ? (
            <Button type="button" size="sm" variant="outline" className="shrink-0" onClick={loadConfig}>
              {t("workspace.pluginStore.retry")}
            </Button>
          ) : null}
          {/* A flex item carrying a plugin's or daemon's words: it may shrink and break anywhere. */}
          {phase === "saveFailed" || phase === "readFailed" ? (
            <span role="alert" className="min-w-0 flex-1 text-xs text-destructive [overflow-wrap:anywhere]">
              {phase === "readFailed"
                ? t("workspace.pluginStore.settingsReadFailed", { message: message ?? "" })
                : t("workspace.pluginStore.settingsFailed", { message: message ?? "" })}
            </span>
          ) : (
            <span role="status" className="min-w-0 flex-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {phase === "loading" ? t("workspace.pluginStore.settingsLoading") : null}
              {phase === "saved" ? t("workspace.pluginStore.settingsSaved") : null}
            </span>
          )}
        </div>
      </form>
    </section>
  );
}


/** A section heading in the store: the title on the left, an optional aside on the right. */
function SectionHeading({ id, title, aside }: { id: string; title: string; aside?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <h3 id={id} className={`min-w-0 break-words ${SECTION_LABEL}`}>{title}</h3>
      {aside ? <span className="shrink-0 text-xs text-muted-foreground">{aside}</span> : null}
    </div>
  );
}

function WidgetVisibility({ pluginId, contributionId, title }: { pluginId: string; contributionId: string; title: string }) {
  const prefs = usePluginWidgetPrefs(pluginId, contributionId);
  // A 24px box to hit, not the 13px native square alone.
  return <label className="inline-flex min-h-6 min-w-6 cursor-pointer items-center justify-center">
    <input type="checkbox" aria-label={title} checked={!prefs.hidden}
      onChange={(event) => setPluginWidgetHidden(pluginId, contributionId, !event.target.checked)} />
  </label>;
}

const KIND_ORDER: readonly Contribution["kind"][] = ["agentProvider", "editor", "panelView", "panelSection", "widget", "theme", "service"];

/**
 * How many unreadable entries "Not loaded" draws before it counts the rest instead (#1118). Well
 * above any real machine's count, and well below the wire's own bound
 * (`MACHINE_PLUGINS_UNREADABLE_MAX`), which a peer can fill.
 */
const UNREADABLE_SHOWN = 20;

/** How many `broken` rows "Not loaded" draws before offering the rest behind an expander (#1196). */
const BROKEN_SHOWN = 20;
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
 * A registry to talk to instead of the one the setting names.
 *
 * The **only** seam this page has for the network, and it exists because the alternative is worse:
 * a scenario or a unit test that stubbed the ambient `fetch` would be stubbing the whole page's
 * network, including the daemon transport, to reach one client. Nothing in the app passes it.
 */
type RegistrySeam = { registryClientForTests?: RegistryClient };

/**
 * The bundled-plugin catalog with independent installation and enablement.
 *
 * A searchable card catalog with contribution and installation filters. Installation and
 * settings are local to this app; machine-dependent enablement uses the local daemon.
 */
export function PluginStorePage({ preferredMachineId, registryClientForTests }: { preferredMachineId?: string } & RegistrySeam) {
  const contextId = useSessionState((s) => s.active.contextId);
  return contextId === "local"
    ? <PluginStoreContent preferredMachineId={preferredMachineId} registryClientForTests={registryClientForTests} />
    : <SharedWorkspacePluginStore preferredMachineId={preferredMachineId} registryClientForTests={registryClientForTests} />;
}

function SharedWorkspacePluginStore({ preferredMachineId, registryClientForTests }: { preferredMachineId?: string } & RegistrySeam) {
  const store = useStoreApi();
  const base = useController();
  const platform = usePlatform();
  const t = useT();
  const [controller, setController] = useState<Controller>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let active = true;
    const local = createLocalPluginController(store, base, undefined, loopbackTokenSource(platform.localDaemon));
    setError(undefined);
    setReady(false);
    // Both connections, chosen per machine. Handing the local one to the whole page is what bound
    // the Store to this box and cost a remote session its editors -- see the note on the router.
    setController(routePluginControllerByMachine(base, local.controller, () => local.machineId()));
    // And this box's package files over the same connection, once it has said which box it is: the
    // workspace's engine may not reach this computer, and a local package's icon would otherwise be
    // asked of it and draw the fallback (#1007).
    let unrouteAssets: (() => void) | undefined;
    void local.load().then(() => {
      if (!active) return;
      const machineId = local.machineId();
      if (machineId !== undefined) unrouteAssets = routePluginAssetsForMachine(machineId, local.assets);
      setReady(true);
    }).catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { active = false; unrouteAssets?.(); local.dispose(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the platform is fixed for the app's life (`main.tsx` builds it once); a scenario's inline stub would restart the Store on every render
  }, [store, base, attempt]);
  if (!controller) return <p role="status" className="p-6 text-sm text-muted-foreground">{t("workspace.pluginStore.loading")}</p>;
  return <AppProvider value={{ store, controller }}>
    <PluginStoreContent
      preferredMachineId={preferredMachineId}
      registryClientForTests={registryClientForTests}
      localUnavailable={!ready}
      localError={error}
      retryLocal={() => setAttempt((value) => value + 1)}
    />
  </AppProvider>;
}

function PluginStoreContent({ preferredMachineId, registryClientForTests, localUnavailable = false, localError, retryLocal }: RegistrySeam & {
  preferredMachineId?: string;
  /** The independent local connection is not ready. Says nothing about any other machine. */
  localUnavailable?: boolean;
  localError?: string;
  retryLocal?: () => void;
} = {}) {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const projectModel = useChatListModel();
  const projectTargets = pluginProjectTargets(projectModel);
  const localMachineId = useSessionState(selectLocalMachineId);
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const activeSession = useSessionState((s) => activeSessionId ? s.sessions.get(activeSessionId) : undefined);
  /*
    Two rosters, each selected as the stable reference the store replaces on change and merged in
    render. Merging inside a selector would mint a new Map per call, which `useSyncExternalStore`
    reads as a snapshot that never settles.
  */
  const activeRows = useSessionState((s) => s.machines);
  const localRows = useSessionState((s) => s.contexts.get("local")?.machines);
  const contextId = useSessionState((s) => s.active.contextId);
  const [chosenMachineId, setChosenMachineId] = useState<string>();
  /*
    Whose plugins this page is about, over the union of the two rosters.

    The union is what lets this page do both of its jobs. A relay workspace does not list the
    reader's own machine, so without the local roster somebody in a shared workspace could not
    manage plugins here (#643); without the active one the page cannot be about the machine a
    session actually runs on (#682). On an id both rosters carry -- this box, shared into a relay
    the reader is also in -- the active context's row wins: that is the context an open resolves
    through, so its roster and its permissions are the truthful ones.
  */
  // Built rather than spread so both halves of the rule hold at once: the active row *wins* a
  // shared id, and the active machines still come *first*, which is what makes the last-resort
  // `machineIds[0]` and the picker's order stable rather than dependent on which map was spread.
  const machineRows = new Map(activeRows);
  for (const [id, row] of localRows ?? []) if (!machineRows.has(id)) machineRows.set(id, row);
  const machineIds = [...machineRows.keys()];
  const known = (id: string | undefined) => (id !== undefined && machineRows.has(id) ? id : undefined);
  // A machine picked on this page beats the route's (a machine's settings page opens the store
  // *for that machine*), which beats the session's, because a plugin is opened for a session and
  // the session lives somewhere; then this box, then the first machine in reach that is awake.
  // Every candidate resolves to a **key** of `machineRows`, including this last-resort one, which
  // is why it reads the entry rather than the row's own `machineId`. The picker's items come from
  // the same keys, and a Radix select handed a value no item carries does not merely display it
  // wrong -- it clears the value and reports the clear as an edit (`ui/select.tsx`).
  // With no chat in front, a shared workspace's active project names a machine as surely as a chat
  // would -- when its checkouts all live on one. Only there: in the local context it is this box.
  const projectMachines = [...new Set(projectTargets.map((target) => target.machineId))];
  const projectMachineId = contextId !== "local" && projectMachines.length === 1 ? projectMachines[0] : undefined;
  const machineId = known(chosenMachineId) ?? known(preferredMachineId) ?? known(activeSession?.machineId)
    ?? known(projectMachineId) ?? known(localMachineId)
    ?? [...machineRows].find(([, row]) => row.online !== false)?.[0] ?? machineIds[0];
  const machine = machineId ? machineRows.get(machineId) : undefined;
  const isThisBox = machineId !== undefined && machineId === localMachineId;
  /*
    The local connection's troubles belong to the local machine and to nothing else.

    Conflating them is the other half of #682: `offline` used to fold `unavailable` in, so a relay
    context with no local daemon painted an "Offline" badge over a remote machine that was up, and
    stood a page-level "could not be loaded" alert over a catalog that had loaded fine.
  */
  const unavailable = localUnavailable && isThisBox;
  const connectionError = isThisBox ? localError : undefined;
  const plugins = machine?.plugins ?? APP_CATALOG;
  /*
    Whether an app-level plugin can be installed *here*. App-level plugins run in this window, not
    on any machine, so one only a remote roster advertises is one this build cannot run -- listing
    it is honest, offering to install it is not. Machine plugins install on the page's machine and
    are gated on `writable` instead.
  */
  const localCatalog = localMachineId === undefined ? undefined : localRows?.get(localMachineId)?.plugins;
  // The catalog is a parameter so a click can pass the store's current one rather than this paint's.
  const installableHere = (plugin: PluginState, catalog = localCatalog) => !appOnly(plugin)
    || APP_CATALOG.some((local) => local.manifest.id === plugin.manifest.id)
    || (catalog ?? []).some((local) => local.manifest.id === plugin.manifest.id);
  // Which Node the daemon would run a service with, from its last `machine.node.result`. Absent
  // until the read below lands; absent never reads as "no Node".
  const nodeRuntime = machine?.nodeRuntime;
  /*
    **Whether this page's commands for this machine travel over the local socket.**

    True only for this box seen from a shared workspace, which is exactly when
    `SharedWorkspacePluginStore` is mounted. In the local context there is no bridge and the roster
    row is the authority as it always was.
  */
  const bridgedHere = contextId !== "local" && isThisBox;
  /*
    Reachable for *management*, which is a different question from reachable over the relay.

    A relay's roster row for the reader's own box reports what the relay can see, and the relay is
    not the path this page takes to it -- a stale or absent presence record there would otherwise
    paint an "Offline" badge over a machine whose daemon is answering on `daemonUrl`, and disable
    every control with it. Same argument as `writable` below; opening is the one thing that really
    does go over the relay, and it is gated on `openable` instead.
  */
  const offline = machine === undefined || (bridgedHere ? unavailable : machine.online === false);
  /*
    Who may change this machine's roster -- gated on **the route the command takes**, not on a
    relay's verdict about a machine it does not speak for.

    Three cases, because there are three routes. This box's writes go over the independent local
    connection, so the only question is whether that connection is up; the daemon on the other end
    enforces the rest. A relayed machine's writes need `manage` rather than `write`: the daemon
    refuses anyone but the machine's owner (`crates/cadred/src/plugins.rs`: any role reads, `Owner`
    writes), and of the relay's two verdicts `manage` is the one that tracks that -- a workspace
    member writes to the machine's sessions and may not reconfigure the machine. With no relay in
    the picture at all, there is nobody to ask and the local daemon decides.

    **Asking `useMachineWritable` for this box would be wrong in a way no test here catches.** The
    relay never lists the reader's own machine, so `machineAccessState(undefined, true, "loaded")`
    is `"unknown"` and `isWritable("unknown")` is false -- managing this box from a shared
    workspace, which is the whole of #643, would lock the moment `GET /machines/access` answered.
    An honest UI, not the enforcement: the daemon still says no to a button this gets wrong.
  */
  const writableHere = useMachineWritable(machineId ?? "");
  const manageable = useMachineManageable(machineId ?? "");
  const relayScoped = useSessionState((s) => s.relayScoped);
  const writable = machineId !== undefined
    && (bridgedHere ? !unavailable : relayScoped ? manageable : writableHere);
  /*
    Opening resolves through the active context (`openPlugin` reads `state.machines`), so a machine
    only this box's roster knows can be managed from here but never opened on -- and a machine the
    relay says is down cannot be opened on either, however well the local socket is doing.
  */
  const activeRow = machineId === undefined ? undefined : activeRows.get(machineId);
  const openable = activeRow !== undefined && activeRow.online !== false;
  const themeId = useSessionState((s) => s.themeId);
  const setThemeId = useSessionState((s) => s.setThemeId);
  const fonts = useSessionState((s) => s.fonts);
  const setFonts = useSessionState((s) => s.setFonts);
  const availableThemes = useSessionState(selectAvailableThemes);
  const installedSet = useSessionState((s) => s.installedPlugins);
  const disabledAppPlugins = useSessionState((s) => s.disabledAppPlugins);
  const isInstalled = (plugin: PluginState) => isPluginInstalled(installedSet, plugin.manifest.id);
  const isEnabled = (plugin: PluginState) => appOnly(plugin) ? !disabledAppPlugins?.includes(plugin.manifest.id) : plugin.enabled;


  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [pendingActions, setPendingActions] = useState<ReadonlyMap<string, PluginAction>>(() => new Map());
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string>();
  const [query, setQuery] = useState("");
  const [installedOnly, setInstalledOnly] = useState(false);
  const [officialOnly, setOfficialOnly] = useState(false);
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  /*
    The package layer's own state. All of it is about *files on a machine* and none of it touches
    the app-wide installed set -- except at the one point `addPackage` records it, which is what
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
  /**
   * The **widening re-confirmation**: present when the daemon has just installed a version whose
   * declaration is not the one the person agreed to, and the plugin is on the machine **disabled**
   * until this dialog is answered (spec 2026-09-30 §5.3).
   *
   * A second dialog rather than a richer first one, and the ordering is forced: the comparison needs
   * the previous version's declaration, which only the daemon holds, and by the time it can be made
   * the package has already been unpacked. So the sequence is add → install → *maybe* this → enable,
   * and `pendingSource` is cleared before it opens because the install it belonged to has finished.
   *
   * `enabled` is what the answer does, and it is the whole reason this dialog has two buttons: the
   * plugin is disabled on the machine right now, and **Yes** is the state change that turns it back
   * on while **No** leaves it exactly as it is. A dialog whose cancel also cancelled the install
   * would be lying about what happened — the files are on disk either way.
   */
  const [pendingChange, setPendingChange] = useState<
    | {
        pluginId: string;
        version: string;
        /** `undefined` when the daemon raised the question without naming a delta — see `addPackage`. */
        added: readonly PluginPermission[] | undefined;
        /** Absent on a screen raised from the roster, which is not about a package arriving. */
        source: PluginInstallRequestMsg | undefined;
        /** The id the answer echoes, so the daemon can refuse an answer to a replaced question. */
        question: string | undefined;
        /** The declaration this screen was raised about, read off the roster the install returned. */
        declared: readonly PluginPermission[] | undefined;
      }
    | undefined
  >();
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
    setPendingActions(new Map());
    /*
      And the package layer's own in-flight state, for `busyIds`' reason and one more.

      Both are cleared by the *generation* guard on the way out of `addPackage` / `deletePackage`, so
      an operation whose page has since changed machine deliberately leaves them alone -- which means
      nothing else would ever put them back, and the Add buttons would stay disabled for the life of
      the page behind an install nobody can report the end of. This is where they come back.

      A confirmation that is still open goes with them. `pendingSource` and `pendingDelete` carry no
      machine, and `addPackage` sends to whichever machine the page is showing *now*: a person who
      opened "Add from file…" for one machine, switched the machine picker, and pressed Add would have
      sent that machine's local path to a different one -- against a dialog that named the first by
      name. Closing it is the honest answer; the source is one click away again.
    */
    setAdding(false);
    setPendingSource(undefined);
    setPendingDetails(undefined);
    setPendingChange(undefined);
    setPendingDelete(undefined);
    setUrlDraft(undefined);
    setUrlProblem(undefined);
    const mine = ++generation.current;
    setLoadError(undefined);
    setActionError(undefined);
    // `unavailable` is this box's own connection, so this skips the read only for the machine that
    // connection serves -- a relayed machine answers over the workspace's controller regardless.
    if (!machineId || offline || unavailable) return;
    void controller.readMachinePlugins(machineId).catch((reason: unknown) => {
      if (generation.current !== mine) return;
      setLoadError(reason instanceof Error ? reason.message : String(reason));
    });
    // Asked alongside the roster so a service plugin's card can say whether it has a Node to run
    // on. The answer lands in the store (`setMachineNodeRuntime`), not here; a daemon that predates
    // the command answers nothing, and the card then says nothing about Node either.
    void controller.readMachineNode(machineId).catch(() => undefined);
  }, [controller, machineId, offline, unavailable]);

  /**
   * **A plugin the daemon is holding re-raises the screen.**
   *
   * The dialog is React state and dies with the window, so somebody who closed the Store — or the
   * app — between the install and the answer would come back to a plugin that is *disabled* with an
   * Enable button the daemon refuses: the question is still open, and only the answer to it settles
   * it. The roster is where the daemon publishes that, so this raises the same screen from there.
   *
   * It raises, it does not prompt: nothing is installed by it, `no` just leaves the plugin off, and
   * when several plugins are held the first is shown and the rest follow as this answers.
   */
  /** One machine's row as this page sees it: the active context's, else this box's. See the union above. */
  const machineRowNow = useCallback((current: ReturnType<typeof store.getState>, id: string) => {
    return current.machines.get(id) ?? current.contexts.get("local")?.machines.get(id);
  }, [store]);

  useEffect(() => {
    if (pendingChange || machineId === undefined) return;
    /*
      Read through `machineRowNow`, which also looks in the local context's rows — and re-run when
      those change, which is the part that is easy to miss: this roster arrives *after* the first
      paint, so an effect keyed only on the machine id would run once against an empty row and never
      again. `activeRows`/`localRows` are the component's own subscriptions to exactly those two
      maps, so they are the right dependencies rather than a second subscription of my own.
    */
    // The row is read straight from the store rather than through `machineRowNow`: that helper is
    // re-created each render, so naming it as a dependency would re-run this effect on every render
    // and leaving it out is what `react-hooks/exhaustive-deps` (rightly) refuses. This reads the
    // same two maps the helper does -- the active context's rows, then the local context's.
    const current = store.getState();
    const row = current.machines.get(machineId) ?? current.contexts.get("local")?.machines.get(machineId);
    const held = row?.plugins?.find((plugin) => plugin.question !== undefined && !plugin.enabled);
    if (held?.question === undefined) return;
    setPendingChange({
      pluginId: held.manifest.id,
      version: held.manifest.version,
      // The roster carries no delta, so the screen uses its neutral wording until an install
      // reports one. It is not a claim that nothing changed; it is the absence of a claim.
      added: undefined,
      declared: held.manifest.permissions,
      question: held.question,
      // **No source**: this screen is not about a package arriving, it is about one that is already
      // here. The dialog omits the line rather than naming an empty path.
      source: undefined,
    });
  }, [machineId, pendingChange, store, activeRows, localRows, machineRowNow]);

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
   * the fallback applies.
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
   *
   * A ref rather than state, because changing it must not re-render, and it is deliberately **not**
   * cleared on cleanup: clearing it is what would let StrictMode's second invocation through.
   */
  const catalogAsked = useRef<string | undefined>(undefined);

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
    if (machine?.plugins !== undefined) setLoadError(undefined);
  }, [machine?.plugins]);

  useEffect(() => {
    setActionError(undefined);
  }, [selectedId]);

  /**
   * Whether the viewer may change this machine's roster **right now**, from the store's enforcing
   * inputs rather than from the last paint.
   *
   * A context, permission or liveness update can land between the paint and the click, so this is
   * re-read before a stale control can put a command on the wire: the machine still allowed, and
   * for this box its connection still up. The caller checks the context separately, because a
   * relay may list a machine under an id another one also uses.
   */
  function machineWritableNow(current: ReturnType<typeof store.getState>): boolean {
    if (!machineId) return false;
    if (current.active.contextId !== "local" && machineId === selectLocalMachineId(current)) return !unavailable;
    return current.relayScoped
      ? current.machineManage.has(machineId)
      : isWritable(machineAccessState(current.machineAccess.get(machineId), current.relayScoped, current.machineAccessStatus));
  }

  async function setInstalled(pluginId: string, enabled: boolean, installed = enabled) {
    const current = store.getState();
    if (current.active.contextId !== contextId) return;
    const currentPlugin = machineId ? machineRowNow(current, machineId)?.plugins?.find((plugin) => plugin.manifest.id === pluginId) : undefined;
    const actionablePlugin = currentPlugin ?? APP_CATALOG.find((plugin) => plugin.manifest.id === pluginId);
    if (!installed) {
      current.setPluginInstalled(pluginId, false);
      return;
    }
    if (!actionablePlugin) return;
    if (appOnly(actionablePlugin)) {
      const localNow = selectLocalMachineId(current);
      if (!installableHere(actionablePlugin, localNow === undefined ? undefined : current.contexts.get("local")?.machines.get(localNow)?.plugins)) return;
      if (!isPluginInstalled(current.installedPlugins, pluginId)) current.setPluginInstalled(pluginId, true);
      store.getState().setAppPluginEnabled(pluginId, enabled);
      return;
    }
    // Liveness follows the route, as `offline` does: this box's writes go over the local socket, so
    // the relay's presence record for it is not the one to ask -- `machineWritableNow` already
    // asked that connection.
    const bridgedNow = current.active.contextId !== "local" && machineId === selectLocalMachineId(current);
    if (!currentPlugin || !machineId || !machineWritableNow(current)
      || (!bridgedNow && machineRowNow(current, machineId)?.online === false)) return;
    const action: PluginAction = !enabled ? "disable"
      : isInstalled(currentPlugin) || currentPlugin.installed?.source === "bundled" ? "enable" : "install";
    const mine = generation.current;
    setPendingActions((current) => new Map(current).set(pluginId, action));
    setBusyIds((current) => new Set(current).add(pluginId));
    setActionError(undefined);
    try {
      if (currentPlugin.enabled !== enabled) {
        /*
          **An Enable on a plugin the daemon is holding carries the question's id.** The daemon
          refuses an answer that does not name the open question — an ordinary Enable must not
          resolve a declaration nobody was shown, which an independent review found — so without
          this the button a person reaches for on a held plugin would be refused, leaving it off with
          only a sentence to explain it. The id comes from the roster, where the daemon publishes it.
        */
        await controller.setMachinePluginEnabled(machineId, pluginId, enabled, currentPlugin.question);
      }
      if (generation.current === mine && store.getState().active.contextId === contextId) store.getState().setPluginInstalled(pluginId, true);
    } catch (reason) {
      if (generation.current === mine) setActionError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (generation.current === mine) {
        setPendingActions((current) => { const next = new Map(current); next.delete(pluginId); return next; });
        setBusyIds((current) => {
          const next = new Set(current);
          next.delete(pluginId);
          return next;
        });
      }
    }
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
  async function addPackage(source: PluginInstallRequestMsg | undefined) {
    // Only the first dialog calls this, and it always has one; the re-raised screen's confirm is
    // `answerPermissionChange`. Guarded rather than asserted, because the two dialogs share a
    // component and a future caller without a source must not install nothing silently.
    if (source === undefined) return;
    // The context this page chose its machine in, re-read before the send rather than only after the
    // answer: another relay may list a machine under the same id, and a confirmation pressed after
    // the context moved would put a package on a different person's machine. `read` closes an open
    // confirmation on a machine change; this covers the change `read` cannot see.
    if (!machineId || store.getState().active.contextId !== contextId || !machineWritableNow(store.getState())) return;
    setPendingSource(undefined);
    setPendingDetails(undefined);
    const mine = generation.current;
    setAdding(true);
    setActionError(undefined);
    try {
      const snapshot = await controller.installMachinePlugin(machineId, source);
      if (generation.current !== mine || store.getState().active.contextId !== contextId) return;
      // Absent only from a daemon that predates the field. Nothing is recorded then, rather than a
      // guess: the roster is the whole machine's, and the wrong id recorded here offers a plugin the
      // person did not add.
      if (snapshot.installed) store.getState().setPluginInstalled(snapshot.installed.pluginId, true);
      /*
        **The widening re-confirmation: the second half of the add, and the half the ruling in §5.3
        is about.**

        The daemon has already compared the two declarations and has already recorded the package
        **disabled on the machine**. All that is left is to ask, and to turn it on if the answer is
        yes — which is why this is not a second install and must not be written as one. Re-sending
        the install to "confirm" would fetch and unpack the package a second time, and the screen
        would be a prompt rather than the confirmation §5.3 says it is.

        `snapshot.installed.permissionsChanged` is `?: boolean` and both absences mean the same
        thing: a result that is not an install's reply at all, and a daemon that predates the rule.
        Neither may raise this screen — a client does not invent a security question its daemon did
        not ask.

        The app-wide record above still stands, deliberately. The package *is* installed and the
        person did ask for it; what is unresolved is whether it may run. Recording it installed and
        leaving the machine bit off is exactly the "installed but off" state the Store already draws
        for a plugin somebody switched off, so this needs no fourth layer to represent it.
      */
      const installed = snapshot.installed;
      if (installed?.permissionsChanged) {
        setPendingChange({
          pluginId: installed.pluginId,
          version: installed.version,
          /*
            **`undefined` is kept as `undefined`, and not collapsed to `[]`.**

            The two are different facts and the screen says different things about them. `[]` is the
            daemon telling us the set changed with *nothing added* — a withdrawal, and the dialog says
            so in as many words. `undefined` is a daemon that raised the question without supplying a
            delta, which establishes nothing about the direction: `permissionsChanged: true` with no
            list is not a removal, and a screen that called it one would be asserting a fact nobody
            sent. Raised by an independent review.
          */
          added: installed.addedPermissions,
          source,
          question: installed.question,
          declared: snapshot.plugins.find((plugin) => plugin.manifest.id === installed.pluginId)?.manifest.permissions,
        });
      }
    } catch (reason) {
      if (generation.current === mine) setActionError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (generation.current === mine) setAdding(false);
    }
  }

  /**
   * Answer the widening re-confirmation (§5.3).
   *
   * **Yes** turns the plugin on, which is the only thing that changes: the package is on disk either
   * way, and the daemon left the machine bit off pending this answer. **No** closes the dialog and
   * does nothing — the plugin stays disabled on this machine, which is the same state a person
   * reaches by switching any plugin off, and the same state that makes it offer no contribution.
   *
   * That asymmetry is why this is not `addPackage` with a flag: `cancel` here must not read like a
   * cancelled install, because it is not one.
   */
  async function answerPermissionChange(accept: boolean) {
    const pending = pendingChange;
    if (!pending || !machineId) return;
    /*
      **Both answers are *sent*, and the difference between them is the boolean.**

      "No" used to return early here, on the reading that leaving the plugin disabled needed no
      command -- it is already off. That is true of the *bit* and false of the **answer**: the daemon
      records that a question is outstanding, and only the answer clears it. An unanswered "no" left
      the daemon waiting, so every later install of that package re-raised a screen the person had
      already dealt with. Found by an independent review of this change.

      So the two buttons send the same command with different arguments, which is what they are: one
      state change, in either direction, and the machine's own record of the answer.
    */
    const mine = generation.current;
    setBusyIds((current) => new Set(current).add(pending.pluginId));
    setActionError(undefined);
    try {
      /*
        **The answer names the question it answers.** Another window can install again while this
        screen is up, and an answer carrying only "turn it on" would enable that declaration, whose
        additions nobody displayed. The daemon refuses an id that is no longer the open question.
      */
      await controller.setMachinePluginEnabled(machineId, pending.pluginId, accept, pending.question);
      // Closed only once the answer landed: see the catch.
      if (generation.current === mine) setPendingChange(undefined);
    } catch (reason) {
      if (generation.current !== mine) return;
      setActionError(reason instanceof Error ? reason.message : String(reason));
      /*
        **The screen survives a failure only while its question is still the open one.**

        A transport failure leaves the question open, so the dialog stays and the answer can be given
        again. A *stale* answer is different: the daemon refused it because the package changed, and
        every button on this dialog would send the same dead id — a screen with no way out, which an
        independent review found. So the roster is re-read, and if this plugin's version is no longer
        the one this screen describes the dialog is closed; the message above says why, and the
        plugin's row (off, with Enable) is where the person goes next.
      */
      try {
        const now = await controller.readMachinePlugins(machineId);
        const current = now.plugins.find((plugin) => plugin.manifest.id === pending.pluginId);
        /*
          "Still the same question" is judged from the roster, not from the refusal's wording (which
          is the daemon's English and is not a contract): the plugin must still be installed, at the
          version this screen describes, **with the declaration it was raised about**. A substitute
          archive can reuse the version, so the version alone would keep a dead dialog up.
        */
        const sameQuestion = current !== undefined
          && current.manifest.version === pending.version
          && sameSet(current.manifest.permissions, pending.declared);
        if (generation.current === mine && !sameQuestion) setPendingChange(undefined);
      } catch {
        // Could not re-read either: keep the dialog, the answer may yet go through.
      }
    } finally {
      if (generation.current === mine) {
        setBusyIds((current) => {
          const next = new Set(current);
          next.delete(pending.pluginId);
          return next;
        });
      }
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
    setActionError(undefined);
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
        setActionError(result.error.message);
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
        setActionError(t("workspace.pluginStore.catalogMismatch", { plugin: entry.displayName }));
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
        setActionError(t("workspace.pluginStore.catalogYanked", { plugin: entry.displayName, version }));
        return;
      }
      /*
        And a release with no archive at all is nothing to confirm. The daemon refuses it after the
        confirmation, which is the wrong side of the dialog to learn it on.
      */
      if (result.value.assets.length === 0) {
        setActionError(t("workspace.pluginStore.catalogNoAsset", { plugin: entry.displayName, version }));
        return;
      }
      // Only for a release that ships one archive; see `PluginInstallDetails`.
      const only = result.value.assets.length === 1 ? result.value.assets[0] : undefined;
      setPendingDetails({
        name: entry.displayName,
        publisher: entry.publisher,
        version,
        permissions: result.value.manifest.permissions,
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
      if (generation.current === mine) setActionError(reason instanceof Error ? reason.message : String(reason));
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
    if (!machineId || store.getState().active.contextId !== contextId || !machineWritableNow(store.getState())) return;
    setPendingDelete(undefined);
    const mine = generation.current;
    const busyKey = target.kind === "directory" ? target.directory : target.pluginId;
    setBusyIds((current) => new Set(current).add(busyKey));
    setActionError(undefined);
    try {
      await controller.uninstallMachinePlugin(
        machineId,
        target.kind === "directory" ? { directory: target.directory } : { pluginId: target.pluginId },
      );
    } catch (reason) {
      if (generation.current === mine) setActionError(reason instanceof Error ? reason.message : String(reason));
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
  async function openEditor(plugin: PluginState, editor: TabContribution) {
    if (!machineId) return;
    const requestedFrom = getWorkspaceDialog();
    const mine = generation.current;
    setBusyIds((current) => new Set(current).add(plugin.manifest.id));
    setActionError(undefined);
    const action = { pluginId: plugin.manifest.id, contributionId: editor.id, title: editor.title };
    // **Store tabs are project-scoped by design** (#998 §5, owner decision 2026-10-26). The store
    // replaces the project sidebar, so a tool that can serve a project opens for the active project
    // whenever it has a checkout on this machine, and survives chat switches. There is deliberately
    // no chat-scoped "Open" beside it: a chat-scoped tab is opened from the chat, not from here.
    // The active chat is used only when no project checkout can serve the tool.
    const projectKey = store.getState().activeProjectKey;
    const hasProject = contributionOffered(plugin, editor.id, "project", store.getState().installedPlugins)
      && projectTargets.some((target) => target.machineId === machineId
        && contributionAvailability(store.getState(), action, { machineId, workspacePath: target.workspacePath }) === undefined);
    const known = contributionScope(plugin.manifest, editor.id)?.max !== "machine" && !hasProject && activeSession?.machineId === machineId
      ? { machineId, workspacePath: activeSession.cwd || undefined, sessionId: activeSession.sessionId }
      : { machineId };
    try {
      const outcome = await openPlugin({ store }, action, known, {
        contextId,
        projects: projectTargets.filter((target) => target.machineId === machineId),
        // The reader left this page, or the chat this open was for is no longer the one in front of them.
        stillWanted: (state) => getWorkspaceDialog() === requestedFrom
          && (!hasProject || state.activeProjectKey === projectKey)
          && (known.sessionId === undefined || state.activeSessionId === known.sessionId),
      });
      if (getWorkspaceDialog() !== requestedFrom) return;
      if (outcome === "opened") closeWorkspacePage();
      else if (typeof outcome === "object") setActionError(t(REFUSAL_KEYS[outcome.refused], { plugin: plugin.manifest.name }));
    } catch (reason) {
      if (getWorkspaceDialog() === requestedFrom) {
        setActionError(reason instanceof Error ? reason.message : String(reason));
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
    if (!isInstalled(plugin) || !isEnabled(plugin)) return undefined;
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
  // apart, above the catalog.
  const catalogPlugins = [...new Map((plugins ?? []).map((plugin) => [plugin.manifest.id, plugin])).values()];
  const selected = catalogPlugins.find((plugin) => plugin.manifest.id === selectedId);
  const installedPlugins = catalogPlugins.filter(isInstalled);
  // Orthogonal to the installed filter: that one is about what is *installed* (the app layer), this
  // one lists package directories the daemon found and could not load at all, so there is nothing to
  // install or enable. Provenance and enablement are different questions about the same package.
  const notLoaded = machine?.pluginsBroken ?? [];
  // A window with an expander, not a cut (#1196): every row here carries a Delete, so hiding rows
  // for good would hide the only control that removes those packages. The wire bound
  // (`MACHINE_PLUGINS_BROKEN_MAX`) is what caps the expanded list.
  // Keyed to the machine it was opened for, so switching machines starts collapsed again rather than
  // carrying one machine's expansion onto another's list (found in review).
  const [brokenExpandedFor, setBrokenExpandedFor] = useState<string>();
  const showAllBroken = machineId !== undefined && brokenExpandedFor === machineId;
  const notLoadedShown = showAllBroken ? notLoaded : notLoaded.slice(0, BROKEN_SHOWN);
  const notLoadedHidden = notLoaded.length - notLoadedShown.length;
  // The same reading, from the other side: entries this *client* could not read out of a roster the
  // daemon sent -- a contribution kind newer than this build. Kept beside `notLoaded` rather than
  // merged, because the two answer different questions (a directory to remove vs. a package that
  // arrived and could not be understood) and only one of them can be acted on.
  const unreadable = machine?.pluginsUnreadable ?? [];
  // Drawn up to a window, and the rest counted (#1118): the list is a peer's to make long, and a page
  // that rendered every row of it would be the cost the bound on the wire exists to cap.
  const unreadableShown = unreadable.slice(0, UNREADABLE_SHOWN);
  const unreadableHidden = unreadable.length - unreadableShown.length;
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
  const catalogEntries = currentCatalog?.ok === true ? [...new Map(currentCatalog.entries.map((entry) => [entry.id, entry])).values()] : [];
  const catalogById = new Map(catalogEntries.map((entry) => [entry.id, entry]));
  const rosterIds = new Set(catalogPlugins.map((plugin) => plugin.manifest.id));
  const isOfficial = (plugin: PluginState) => {
    const entry = catalogById.get(plugin.manifest.id);
    return OFFICIAL_PLUGIN_IDS.has(plugin.manifest.id) || (entry !== undefined && isOfficialCatalogEntry(entry));
  };
  const officialCount = catalogPlugins.filter(isOfficial).length
    + catalogEntries.filter((entry) => !rosterIds.has(entry.id) && isOfficialCatalogEntry(entry)).length;
  const installedCount = installedPlugins.length
    + catalogEntries.filter((entry) => !rosterIds.has(entry.id) && isPluginInstalled(installedSet, entry.id)).length;
  /*
    Filtered **here**, not by asking the registry again with `?q=`.

    The search box is a keystroke stream; a request per keystroke is the loop the once-a-day rule
    exists to prevent, and it would put the catalog into a loading state on every character while a
    reader watched. One page is what a catalog of this size is, and the box already filters the
    machine's own list the same way.
  */
  const visibleCatalog = catalogEntries.filter((entry) => !rosterIds.has(entry.id)
    && (!installedOnly || isPluginInstalled(installedSet, entry.id))
    && (!officialOnly || isOfficialCatalogEntry(entry))
    && activeKind === "all"
    && [entry.displayName, entry.id, entry.publisher, entry.description ?? ""]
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
    if (installedOnly && !isInstalled(plugin)) return false;
    if (officialOnly && !isOfficial(plugin)) return false;
    if (activeKind !== "all" && !plugin.manifest.contributions.some((c) => c.kind === activeKind)) return false;
    if (needle.length === 0) return true;
    const haystack = [
      plugin.manifest.name,
      plugin.manifest.id,
      plugin.manifest.description ?? "",
      catalogById.get(plugin.manifest.id)?.publisher ?? "",
      ...plugin.manifest.contributions.map(contributionName),
      ...plugin.manifest.contributions.map((c) => t(KIND_KEYS[c.kind])),
    ].join("\n").toLocaleLowerCase();
    return haystack.includes(needle);
  });

  const machineName = machine?.name || machineId || t("workspace.home.thisMachine");

  const editorOf = (plugin: PluginState) => plugin.manifest.contributions.find(isTabContribution);
  /** A service declares what runs it; only a Node service is short of anything when the machine has no Node. */
  const needsNode = (plugin: PluginState) =>
    nodeRuntime !== undefined
    && nodeRuntime.node === null
    && plugin.manifest.contributions.some((contribution) => contribution.kind === "service" && (contribution.runtime ?? "node") === "node");

  const actionButtons = (plugin: PluginState) => {
    const editors = plugin.manifest.contributions.filter(isTabContribution)
      // Help delivery opens from an accepted task, so it does not need a Store button.
      .filter(entry => plugin.manifest.id !== "cadre.gear-zero-help" || entry.id !== "cadre.gear-zero-help.delivery");
    const zeroPlugin = ["cadre.gear-zero-sync", "cadre.gear-zero-help"].includes(plugin.manifest.id);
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
    const locallyAvailable = installableHere(plugin);
    const installed = isInstalled(plugin);
    const bundled = plugin.installed?.source === "bundled" || APP_CATALOG.includes(plugin);
    const enabled = installed && isEnabled(plugin);
    const pending = pendingActions.get(plugin.manifest.id);
    const action = installed ? "uninstall" : "install";
    const waiting = appBusy && (pending === action || pending === undefined);
    const actionLabel = t(waiting
      ? installed ? "workspace.pluginStore.uninstalling" : "workspace.pluginStore.installing"
      : installed ? "workspace.pluginStore.uninstall" : "workspace.pluginStore.install");
    const actionAria = t(waiting
      ? installed ? "workspace.pluginStore.statusUninstalling" : "workspace.pluginStore.statusInstalling"
      : installed ? "workspace.pluginStore.uninstallAria" : "workspace.pluginStore.installAria",
      { plugin: plugin.manifest.name });
    // Offerable from where this page stands: with the active chat (session level), or for one of
    // the active project's checkouts on this machine (project level) -- the resolver asks which.
    const state = store.getState();
    const sessionMatches = activeSession !== undefined && activeSession.machineId === machineId;
    // Opening goes over the active context, so it needs that context's row for this machine, up.
    const canOpen = openable && !offline && !busy;
    const openButtons = editors.map((entry) => {
      const action = { pluginId: plugin.manifest.id, contributionId: entry.id, title: entry.title };
      const offered = (level: "machine" | "project" | "session") => contributionOffered(plugin, entry.id, level, state.installedPlugins);
      const withChat = machineId !== undefined && sessionMatches && offered("session")
        && contributionAvailability(state, action, { machineId, workspacePath: activeSession.cwd || undefined, sessionId: activeSession.sessionId }) === undefined;
      const forProject = machineId !== undefined && offered("project")
        && projectTargets.some((target) => target.machineId === machineId && contributionAvailability(state, action, { machineId, workspacePath: target.workspacePath }) === undefined);
      const forMachine = machineId !== undefined && offered("machine")
        && contributionAvailability(state, action, { machineId }) === undefined;
      if (!canOpen || !(withChat || forProject || forMachine)) return null;
      return <Button key={entry.id} size="sm" variant="default" className="h-7 rounded-full px-3 text-xs"
        aria-label={zeroPlugin ? `Open ${editors.length > 1 ? entry.title : plugin.manifest.name}` : t("workspace.pluginStore.openAria", { plugin: editors.length > 1 ? entry.title : plugin.manifest.name })}
        onClick={() => void openEditor(plugin, entry)}>
        {editors.length > 1 ? entry.title : zeroPlugin ? "Open" : t("workspace.pluginStore.open")}
      </Button>;
    });
    /*
      The **package** layer, and the third kind of control on a card: files on this machine, which is
      not the same question as either install or enable.

      *Revert to bundled* and *Delete package* are one command (`uninstall { pluginId }`) under two
      names, because deleting the installed copy of an id this build also ships means the bundled twin
      loads again -- so `shadowed` decides which sentence is true, and it wins when both could be
      drawn. A `bundled` package offers neither: the daemon refuses to delete out of its own install
      tree. So does a roster with no `installed` at all, which is a daemon that predates packages and
      therefore cannot be asked. An app-level entry drawn from this build's own manifests with no
      machine behind it has no `installed` either, so it offers neither.

      `shadowed` alone decides it, and **not** the app-wide `installed` flag: whether a plugin is
      offered anywhere has nothing to do with which files a delete would leave behind.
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
        {openButtons}
        {/*
          The registry has a newer version this daemon can run. The same `registry` install path a
          catalog row's *Get* takes, confirmation and all -- an update replaces software that is
          running, so it is not a quieter operation than an install and must not have a quieter
          dialog. Gated on the same writes as the package buttons.
        */}
        {update ? (
          <Button
            size="sm"
            variant="outline"
            className="h-7 rounded-full px-3 text-xs"
            disabled={!writable || offline || busy}
            aria-label={t("workspace.pluginStore.catalogUpdateAria", { plugin: plugin.manifest.name, version: update.to })}
            onClick={() => void getFromRegistry(update.entry, update.to)}
          >
            {t("workspace.pluginStore.catalogUpdate", { version: update.to })}
          </Button>
        ) : null}
        {!bundled ? <Button
          size="sm"
          variant={installed ? "secondary" : "default"}
          className={cn("h-7 rounded-full px-3 text-xs", installed && "shadow-none")}
          disabled={busy || (!installed && (!locallyAvailable || (!appOnly(plugin) && (!writable || offline))))}
          aria-label={actionAria}
          aria-busy={busy}
          onClick={() => void setInstalled(plugin.manifest.id, !installed)}
        >
          {actionLabel}
        </Button> : null}
        {bundled || installed ? (
          <Button size="sm" variant={enabled ? "secondary" : "default"}
            className={cn("h-7 rounded-full px-3 text-xs", enabled && "shadow-none")}
            disabled={busy || !locallyAvailable || (!appOnly(plugin) && (!writable || offline))}
            aria-busy={appBusy && (pending === "disable" || pending === "enable")}
            aria-label={t(enabled ? "workspace.pluginStore.disableAria" : "workspace.pluginStore.enableAria", { plugin: plugin.manifest.name })}
            onClick={() => void setInstalled(plugin.manifest.id, !enabled, true)}>
            {t(appBusy && (pending === "disable" || pending === "enable")
              ? enabled ? "workspace.pluginStore.disabling" : "workspace.pluginStore.enabling"
              : enabled ? "workspace.pluginStore.disable" : "workspace.pluginStore.enable")}
          </Button>
        ) : null}
        {packageAction ? (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 rounded-full px-3 text-xs text-destructive hover:text-destructive"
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
      ? pendingActions.get(plugin.manifest.id) === "disable"
        ? "workspace.pluginStore.disabling"
        : pendingActions.get(plugin.manifest.id) === "enable"
          ? "workspace.pluginStore.enabling"
          : isInstalled(plugin)
        ? "workspace.pluginStore.statusUninstalling"
        : "workspace.pluginStore.statusInstalling"
      : !isInstalled(plugin) ? "workspace.pluginStore.statusNotInstalled"
        : isEnabled(plugin) ? "workspace.pluginStore.statusInstalled" : "workspace.pluginStore.statusDisabled",
    { plugin: plugin.manifest.name },
  );

  return (
    <div className="scrollbar-monaco h-full overflow-y-auto bg-card px-6 py-5 sm:px-12 sm:py-6">
      <div className="mx-auto grid max-w-4xl">
        <header className="grid gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className={PAGE_TITLE}>{t("workspace.page.pluginsTitle")}</h2>
            {offline ? (
              <span className="rounded-full bg-accent px-2 py-0.5 text-xs text-muted-foreground">
                {t("workspace.pluginStore.offlineBadge")}
              </span>
            ) : null}
          </div>
          <p className="text-sm text-muted-foreground">{t("workspace.pluginStore.lead", { machine: machineName })}</p>
          {/* Several machines in reach: say which one this page is about, and let the reader change
              it. One machine needs no picker -- the lead already names it. Values are encoded
              because a machine id is an opaque string and `NOTHING_ITEM` is the bare "none"; see
              `ui/select.tsx`. */}
          {machineIds.length > 1 ? (
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground">{t("workspace.pluginStore.machinePicker")}</span>
              <Select
                value={machineId === undefined ? NOTHING_ITEM : itemForValue(machineId)}
                onValueChange={(next) => setChosenMachineId(valueForItem(next))}
              >
                <SelectTrigger aria-label={t("workspace.pluginStore.machinePickerAria")} size="sm" className="w-56">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {machineIds.map((id) => (
                    <SelectItem key={id} value={itemForValue(id)}>{machineRows.get(id)?.name || id}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {offline ? <p className="text-xs text-muted-foreground">{t("workspace.pluginStore.offline", { machine: machineName })}</p> : null}
          {loadError || connectionError ? (
            <div className="grid justify-items-start gap-3">
              <p role="alert" className="text-xs text-destructive">{t("workspace.pluginStore.loadFailed", { message: connectionError ?? loadError })}</p>
              <Button size="sm" variant="outline" onClick={connectionError ? retryLocal : read}>{t("workspace.pluginStore.retry")}</Button>
            </div>
          ) : null}
          {actionError && selected === undefined ? (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{actionError}</span>
              <Button size="xs" variant="ghost" onClick={() => setActionError(undefined)}>
                {t("workspace.pluginStore.dismissError")}
              </Button>
            </div>
          ) : null}
          {plugins === undefined && !offline && loadError === undefined ? <p role="status" className="text-sm text-muted-foreground">{t("workspace.pluginStore.loading")}</p> : null}
        </header>

        {plugins !== undefined ? <>
        <div className="flex flex-col items-start gap-5 py-5">
          <div role="group" aria-label={t("workspace.pluginStore.filterAria")} className="flex flex-wrap gap-x-1.5 gap-y-3">
            {(["all", ...kinds] as const).map((kind) => (
              <button key={kind} type="button" aria-pressed={activeKind === kind}
                className={cn("rounded-full border px-3 py-1 text-xs transition-colors", FOCUS_RING,
                  activeKind === kind ? "border-foreground bg-foreground text-background" : "border-border hover:bg-accent")}
                onClick={() => setKindFilter(kind)}>
                {kind === "all" ? t("workspace.pluginStore.filterAll") : t(KIND_KEYS[kind])}
              </button>
            ))}
            <button type="button" aria-pressed={installedOnly}
              className={cn("inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors", FOCUS_RING,
                installedOnly ? "border-foreground bg-foreground text-background" : "border-border hover:bg-accent")}
              onClick={() => setInstalledOnly((value) => !value)}>
              <CircleCheck className="h-3.5 w-3.5" aria-hidden />{t("workspace.pluginStore.installed")} {"·"}
              <span className="opacity-60">{installedCount}</span>
            </button>
            <button type="button" aria-pressed={officialOnly}
              className={cn("inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors", FOCUS_RING,
                officialOnly ? "border-foreground bg-foreground text-background" : "border-border hover:bg-accent")}
              onClick={() => setOfficialOnly((value) => !value)}>
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden />{t("workspace.pluginStore.official")} {"·"}
              <span className="opacity-60">{officialCount}</span>
            </button>
          </div>
          <div className="flex w-full flex-wrap items-center gap-2">
            <div className="relative w-56 max-w-full">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input ref={searchBox} type="search" value={query} onChange={(event) => setQuery(event.target.value)}
                placeholder={t("workspace.pluginStore.searchPlaceholder")} aria-label={t("workspace.pluginStore.searchPlaceholder")}
                className="h-8 rounded-full pl-8 pr-3 text-xs md:text-xs" />
            </div>
            {/* Drawn only where a picked path would mean something: the local box, in a window with a
                host to open a native dialog. See `canInstallFromFile`. */}
            {canAddFile ? (
              <Button
                size="sm"
                variant="outline"
                className="h-8 rounded-full px-3 text-xs"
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
              className="h-8 rounded-full px-3 text-xs"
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
              className="grid w-full gap-1.5 rounded-xl border border-border bg-card p-3"
              onSubmit={(event) => { event.preventDefault(); submitUrl(); }}
            >
              <label className="text-xs font-medium" htmlFor="plugin-store-package-url">
                {t("workspace.pluginStore.packageUrlLabel")}
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  id="plugin-store-package-url"
                  className="h-8 min-w-0 flex-1 basis-56 text-xs md:text-xs"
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
        {/*
          What the daemon found and refused, and what this client could not read.

          **One list, two producers, and the reason they are one list is that to a person they are
          one fact**: a plugin that is not there. `pluginsBroken` is a package *directory* the daemon
          could not load -- a manifest that will not parse, an engine range that does not admit this
          build, a named file that is absent -- and `pluginsUnreadable` is an entry a *reader* could
          not read, which is what a contribution kind newer than this build produces. Both used to be
          the same disappearance from the catalog with nothing said.

          Directory and reason verbatim, in monospace, because both are the producer's own words
          about one package -- a paraphrase would cost the reader the exact file name in the reason.
          The directory is **root-relative** (`<id>/<version>`, or a bundled package's own directory
          name), never the machine's absolute path: the daemon does not send one, because a roster is
          readable by a collaborator who has no business knowing the owner's user name or checkout
          layout. It is also exactly what `machine.plugins.uninstall` takes as its `directory`, which
          is how the Delete on each row removes one.

          An **unreadable** entry has neither a directory nor, sometimes, an id -- the document that
          would have carried them is the one that failed -- so it is named by whatever it got far
          enough to say, and it offers no Delete: this page has no directory to send, so a button
          would be a control that can only refuse.
        */}
        {notLoaded.length > 0 || unreadable.length > 0 ? (
          <section aria-labelledby="plugin-store-not-loaded" className="grid gap-3 pb-3">
            <SectionHeading
              id="plugin-store-not-loaded"
              title={t("workspace.pluginStore.notLoaded")}
              aside={t("workspace.pluginStore.notLoadedLead", { machine: machineName })}
            />
            <ul className="grid gap-2">
              {unreadableShown.map((entry, index) => (
                <li
                  // A refused entry has no stable key -- the id is frequently the thing that failed
                  // to parse -- so this is its position in the list the producer sent, which is the
                  // only identity it has and is stable for as long as the list is.
                  key={`unreadable-${index}`}
                  className="grid gap-1 rounded-xl border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs"
                >
                  <span className="break-words font-medium">
                    {entry.name ?? entry.pluginId ?? t("workspace.pluginStore.unreadableUnknown")}
                  </span>
                  {/* The category, in the reader's own language, and *then* whatever else the
                      producer had to say. A card that showed only a raw sentence would be English
                      prose in a Chinese UI; one that showed only the category would lose the file
                      name the daemon put in its reason. */}
                  <span className="break-words text-muted-foreground">{t(unreadableKey(entry.reason))}</span>
                  {entry.pluginId !== undefined && entry.name !== undefined ? (
                    <code className="break-all font-mono text-muted-foreground">{entry.pluginId}</code>
                  ) : null}
                </li>
              ))}
              {unreadableHidden > 0 ? (
                <li className="px-4 text-xs text-muted-foreground" data-testid="plugin-store-unreadable-more">
                  {t("workspace.pluginStore.unreadableMore", { count: unreadableHidden })}
                </li>
              ) : null}
              {notLoadedShown.map((entry) => (
                <li key={entry.directory} className="grid gap-1 rounded-xl border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs">
                  <code className="break-all font-mono font-medium">{entry.directory}</code>
                  {/* The category first, in the reader's language, when the daemon gave one -- then its
                      own sentence verbatim. The sentence carries the file name a person needs and only
                      the daemon could write it; the category is what makes the row readable under a
                      Chinese UI, where the sentence alone would be English prose. An older daemon sends
                      no category, and the row reads exactly as it did. */}
                  {entry.category !== undefined ? (
                    <span className="break-words text-muted-foreground">{t(unreadableKey(entry.category))}</span>
                  ) : null}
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
              {notLoadedHidden > 0 ? (
                <li className="px-4">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2.5 text-xs"
                    data-testid="plugin-store-broken-more"
                    onClick={() => setBrokenExpandedFor(machineId)}
                  >
                    {t("workspace.pluginStore.brokenMore", { count: notLoadedHidden })}
                  </Button>
                </li>
              ) : null}
            </ul>
          </section>
        ) : null}
        <PluginCatalogList
          state={catalogState}
          client={registry}
          daemonVersion={daemonVersion}
          installed={catalogPlugins}
          appInstalledIds={installedSet}
          busyIds={busyIds}
          disabled={!writable || offline || adding}
          query={query}
          onGet={(entry) => void getFromRegistry(entry, entry.latest.version)}
          emptyContent={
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
                  setInstalledOnly(false);
                  setOfficialOnly(false);
                  setKindFilter("all");
                  searchBox.current?.focus();
                }}
              >
                {t("workspace.pluginStore.clearFilters")}
              </Button>
            </div>
          }
        >
              {visiblePlugins.map((plugin) => {
                const availability = offline
                  ? t("workspace.pluginStore.offlineBadge")
                  : !writable
                    ? t("workspace.pluginStore.unavailable")
                    : undefined;
                return (
                  <li key={plugin.manifest.id} className="flex min-w-0 flex-col gap-3 border-b border-border/60 py-6">
                    <span className="sr-only" role="status" aria-live="polite">{statusText(plugin)}</span>
                    <button
                      type="button"
                      className={cn("flex min-w-0 flex-1 items-start gap-3 rounded-lg text-left", FOCUS_RING)}
                      aria-label={t("workspace.pluginStore.details", { plugin: plugin.manifest.name })}
                      onClick={() => setSelectedId(plugin.manifest.id)}
                    >
                      <PluginIcon machineId={machineId} plugin={plugin} className="h-14 w-14" />
                      <span className="min-w-0 w-full flex-1">
                        <span className="block text-base font-semibold leading-snug [overflow-wrap:anywhere]">{plugin.manifest.name}</span>
                        {/* Its own line, not a badge beside the name: the name row is already the
                            first thing to give way, and a notice that costs the plugin its name is
                            a notice about the wrong thing. */}
                        {needsNode(plugin) ? (
                          <span
                            role="note"
                            aria-label={t("workspace.pluginStore.needsNodeAria", { plugin: plugin.manifest.name })}
                            className="mt-0.5 block text-xs text-destructive"
                          >
                            {t("workspace.pluginStore.needsNode")}
                          </span>
                        ) : null}
                        {/* Loaded but unable to run: a requirement or the point it extends is missing,
                            off, or incompatible. The daemon's sentences, because it is the one that knows. */}
                        {plugin.blocked !== undefined && plugin.blocked.length > 0 ? (
                          <span role="note" data-plugin-blocked="" className="mt-0.5 block text-xs text-destructive [overflow-wrap:anywhere]">
                            {t("workspace.pluginStore.blocked")}: {plugin.blocked.join(" ")}
                          </span>
                        ) : null}
                        {plugin.manifest.description ? (
                          <span className="mt-1 line-clamp-2 text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{plugin.manifest.description}</span>
                        ) : null}
                        <SourceBadge plugin={plugin} />
                        {isOfficial(plugin) ? (
                          <span className="mt-1 mr-1 inline-flex rounded-full bg-accent px-1.5 py-0.5 text-2xs text-muted-foreground">{t("workspace.pluginStore.official")}</span>
                        ) : null}
                        {isInstalled(plugin) ? (
                          <span className="mt-1 mr-1 inline-flex rounded-full bg-accent px-1.5 py-0.5 text-2xs text-muted-foreground">{t("workspace.pluginStore.installed")}</span>
                        ) : null}
                        {availability ? (
                          <span className="mt-1 inline-flex rounded-full bg-accent px-1.5 py-0.5 text-2xs text-muted-foreground">{availability}</span>
                        ) : null}
                      </span>
                    </button>
                    {/* Buttons wrap their own label, as in the drawer footer: `flex-wrap` only moves whole
                        buttons, and a long contribution title in this indented column would
                        otherwise run past the card. */}
                    <div className="mt-auto flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 pl-[4.25rem] [&>button]:h-auto [&>button]:min-h-7 [&>button]:max-w-full [&>button]:whitespace-normal [&>button]:[overflow-wrap:anywhere]">
                      {/* The note above is worth saying about any machine; the button is not. That
                          page reads the runtime over the *ambient* controller, so for a machine
                          only this box's roster knows it would open on a `machine.node.read` the
                          active transport cannot route. A dead end is worse than no button. */}
                      {needsNode(plugin) && openable ? (
                        <Button
                          size="sm"
                          variant="outline"
                          aria-label={t("workspace.pluginStore.setUpNodeAria")}
                          // Where the runtime is configured: the machine's own Node.js page, for
                          // this box as for any other (design 2026-09-07 §D5).
                          onClick={() => { if (machineId) openMachineSettings({ machineId, machineName, section: "node" }); }}
                        >
                          {t("workspace.pluginStore.setUpNode")}
                        </Button>
                      ) : null}
                      {actionButtons(plugin)}
                    </div>
                  </li>
                );
              })}
        </PluginCatalogList>
        </> : null}
      </div>

      {/* Every add goes through this, file, URL and registry alike: one place says what installing a
          package grants, so there is no second route that could stop saying it. */}
      {pendingSource ? (
        <PluginInstallDialog
          source={pendingSource}
          machineName={machineName}
          {...(pendingDetails === undefined ? {} : { details: pendingDetails })}
          onConfirm={(source) => void addPackage(source)}
          onCancel={() => { setPendingSource(undefined); setPendingDetails(undefined); }}
        />
      ) : null}

      {/*
        And the **re-raised** screen, when the install that just landed declares more than the one it
        replaced (spec 2026-09-30 §5.3). A second `<PluginInstallDialog>` rather than a mode on the
        first, because the two cannot be open at once by construction: this one only exists after an
        install answered, and the confirmation that started that install is closed by then.
      */}
      {pendingChange ? (
        <PluginInstallDialog
          source={pendingChange.source}
          machineName={machineName}
          change={{ version: pendingChange.version, added: pendingChange.added }}
          onConfirm={() => void answerPermissionChange(true)}
          onCancel={() => void answerPermissionChange(false)}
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
              <DialogDescription className="[overflow-wrap:anywhere]">
                {pendingDelete.kind === "directory"
                  ? t("workspace.pluginStore.packageDeleteDirectoryBody", { directory: pendingDelete.directory, machine: machineName })
                  : t(
                    pendingDelete.kind === "revert" ? "workspace.pluginStore.packageRevertBody" : "workspace.pluginStore.packageDeleteBody",
                    { plugin: pendingDelete.pluginName, machine: machineName },
                  )}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="flex-wrap">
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
                {isOfficial(selected) ? <span className="rounded-full bg-accent px-2 py-1">{t("workspace.pluginStore.official")}</span> : null}
                {isInstalled(selected) ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-accent px-2 py-1">
                    <Check className="h-3 w-3" aria-hidden />{t(isEnabled(selected) ? "workspace.pluginStore.installed" : "workspace.pluginStore.disabled")}
                  </span>
                ) : null}
                <span className="rounded-full bg-accent px-2 py-1">
                  {t("workspace.pluginStore.version", { version: selected.manifest.version })}
                </span>
              </div>
            </DialogHeader>

            <div className="grid gap-5 p-5">
              <section aria-labelledby="plugin-store-permissions">
                <h3 id="plugin-store-permissions" className={`${EYEBROW} flex items-center gap-2`}>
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

              {machineId && (selected.manifest.settings?.length ?? 0) > 0 ? (
                <PluginSettingsForm machineId={machineId} plugin={selected} writable={writable && !offline} />
              ) : null}

              <section aria-labelledby="plugin-store-contributions">
                <h3 id="plugin-store-contributions" className={EYEBROW}>{t("workspace.pluginStore.contributions")}</h3>
                <ul className="mt-2 grid gap-2">
                  {selected.manifest.contributions.map((contribution) => {
                    const theme = contribution.kind === "theme" ? offeredTheme(selected, contribution) : undefined;
                    const applied = theme !== undefined && themeId === theme.id;
                    return (
                      <li key={contribution.id} className="flex items-center justify-between gap-3 rounded-md bg-accent px-3 py-2 text-xs">
                        <span className="min-w-0 truncate">{contributionName(contribution)}</span>
                        <span className="flex shrink-0 items-center gap-2">
                          <span className="text-muted-foreground">{t(KIND_KEYS[contribution.kind])}</span>
                          {isInstalled(selected) && isEnabled(selected) && contribution.kind === "widget" ? (
                            <WidgetVisibility pluginId={selected.manifest.id} contributionId={contribution.id} title={contributionName(contribution)} />
                          ) : null}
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
                && editorOf(selected)?.scope.min !== "machine"
                && activeSession?.machineId !== machineId ? (
                  <p className="text-xs text-muted-foreground">{t("workspace.pluginStore.openHint", { machine: machineName })}</p>
                ) : null}
              {actionError ? (
                <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">
                  {actionError}
                </p>
              ) : null}
            </div>

            <DialogFooter className={cn("mt-auto flex-wrap border-t border-border p-5 [&>button]:h-auto [&>button]:min-h-8 [&>button]:max-w-full [&>button]:whitespace-normal", isEnabled(selected) && "justify-between")}>
              {actionButtons(selected)}
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </div>
  );
}
