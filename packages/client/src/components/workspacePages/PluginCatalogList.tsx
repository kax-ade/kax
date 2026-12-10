/**
 * One Plugin Store list combining loaded rows with registry-only packages. The page owns catalog
 * fetching, deduplication and filters. Registry failures render as a quiet line while loaded rows
 * remain usable.
 *
 * # The button is *Get*
 *
 * Never "Install". The Store already spends *Install* and *Uninstall* on the app-wide layer, and
 * *Add from file…* and *Delete package* on package files (plan 2), so a third verb for "download
 * this from the registry, put it on the machine, and record the app layer" is the only way the
 * three layers stay distinguishable on one page.
 *
 * # Nothing a registry sent becomes a URL here
 *
 * The icon is bytes, fetched and typed by `registryClient.readCatalogIcon` and drawn from a `blob:`
 * this component minted — not `iconUrl` in an `<img src>`, which the shipped
 * `img-src 'self' data: blob:` blocks and which would let a compromised registry choose the origin
 * an image loads from. Everything else a row draws is text under a zod schema.
 */

import { Children, useEffect, useState, type ReactNode } from "react";
import type { MachinePluginStateMsg, PluginCatalogEntryMsg } from "@cadre/protocol";
import { PluginIcon } from "../pluginIcon.js";
import { Button } from "../ui/button.js";
import { Tooltip } from "../ui/tooltip.js";
import { useT } from "../../i18n/index.js";
import { enginesAdmit } from "../../plugins/pluginUpdates.js";
import type { RegistryClient, RegistryError } from "../../plugins/registryClient.js";

/**
 * What the page knows about the catalog right now.
 *
 * `idle` and `failed` are deliberately different: nothing has been asked (no registry configured,
 * or the daily check has not come round) versus something was asked and did not work. Collapsing
 * them would put "the registry could not be reached" on screen for a registry nobody contacted.
 */
export type CatalogState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; entries: readonly PluginCatalogEntryMsg[] }
  | { kind: "failed"; error: RegistryError };

export const isOfficialCatalogEntry = (entry: PluginCatalogEntryMsg): boolean =>
  entry.publisher === "cadre" && entry.id.startsWith("cadre.");

/**
 * A catalog row's artwork, as bytes rather than as an address.
 *
 * `undefined` while the read is in flight, when the row's plugin ships no icon, and when the read
 * failed — {@link PluginIcon} draws the contribution-kind fallback in all three, which is the same
 * answer it gives a roster entry with no artwork. Nothing retries: a catalog page is redrawn on
 * every keystroke in the search box, and a per-row retry loop against a service that is refusing is
 * exactly the shape of request storm the once-a-day rule exists to prevent.
 */
function useCatalogIcon(client: RegistryClient | undefined, entry: PluginCatalogEntryMsg): string | undefined {
  const [url, setUrl] = useState<string>();
  const hasIcon = entry.iconUrl !== undefined;
  const pluginId = entry.id;
  const base = client?.baseUrl;
  useEffect(() => {
    // No icon on this version means the route answers `404` forever; asking anyway would be one
    // guaranteed-failing request per row per open.
    if (!hasIcon || client === undefined) return;
    const abort = new AbortController();
    let minted: string | undefined;
    void client.readCatalogIcon(pluginId, abort.signal).then((result) => {
      if (abort.signal.aborted || !result.ok) return;
      minted = URL.createObjectURL(result.value);
      setUrl(minted);
    });
    return () => {
      abort.abort();
      if (minted !== undefined) URL.revokeObjectURL(minted);
      setUrl(undefined);
    };
    // `base` rather than `client`: the page mints a client per registry URL, and re-reading every
    // icon because a memo was rebuilt would be a request storm with nothing new to show.
  }, [base, pluginId, hasIcon]); // eslint-disable-line react-hooks/exhaustive-deps
  return url;
}

/**
 * A catalog row's plugin as {@link PluginIcon} reads one.
 *
 * A catalog page carries no manifest — that is what the version document is for — so there is no
 * `icon.glyph` to honour and no contribution to name a kind from. Both fall out to `Puzzle`, which
 * is `pluginIcon`'s own answer for a plugin that contributes nothing it recognises; the point of
 * going through the shared component anyway is that the fallback is *one* fallback rather than a
 * second one written here that could drift from it.
 */
function asIconSubject(entry: PluginCatalogEntryMsg): Pick<MachinePluginStateMsg, "manifest" | "iconFile"> {
  return {
    manifest: {
      id: entry.id,
      name: entry.displayName,
      version: entry.latest.version,
      engines: entry.latest.engines,
      permissions: [],
      contributions: [],
    },
  };
}

function CatalogRow({
  entry,
  client,
  installedVersion,
  appInstalled,
  compatible,
  busy,
  disabled,
  onGet,
}: {
  entry: PluginCatalogEntryMsg;
  client: RegistryClient | undefined;
  /**
   * The version whose **files** are already on this machine, when the machine has this package from
   * the registry.
   *
   * Strictly the package layer, and the badge below says so in those words rather than borrowing
   * "Installed": a package can be on a machine while its plugin is *not* in the app-wide installed
   * set — somebody pressed Uninstall — and a row that said "Installed" there would be claiming the
   * one thing that is false. The plugin appears in the machine's own list above with an **Install**
   * button, which is the control that records the app layer. An independent review found the two
   * layers collapsed here.
   */
  installedVersion?: string;
  appInstalled: boolean;
  compatible: boolean;
  busy: boolean;
  disabled: boolean;
  onGet(entry: PluginCatalogEntryMsg): void;
}) {
  const t = useT();
  const icon = useCatalogIcon(client, entry);
  const upToDate = installedVersion === entry.latest.version;
  return (
    <li
      data-testid="plugin-catalog-row"
      data-plugin-id={entry.id}
      className="flex min-w-0 flex-col gap-3 border-b border-border/60 py-6"
    >
      <div className="flex min-w-0 items-start gap-3">
        <PluginIcon plugin={asIconSubject(entry)} src={icon} className="h-14 w-14" />
        <div className="min-w-0 flex-1">
          <span className="block text-base font-semibold leading-snug [overflow-wrap:anywhere]">{entry.displayName}</span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="[overflow-wrap:anywhere]">{t("workspace.pluginStore.catalogPublisher", { publisher: entry.publisher })}</span>
            <span>{t("workspace.pluginStore.catalogVersion", { version: entry.latest.version })}</span>
            {isOfficialCatalogEntry(entry) ? <span className="rounded-full bg-accent px-1.5 py-0.5 text-2xs">{t("workspace.pluginStore.official")}</span> : null}
            {appInstalled ? <span className="rounded-full bg-accent px-1.5 py-0.5 text-2xs">{t("workspace.pluginStore.installed")}</span> : null}
            {upToDate ? <span className="rounded-full bg-accent px-1.5 py-0.5 text-2xs">{t("workspace.pluginStore.catalogOnMachine")}</span> : null}
            {compatible ? null : (
              <span
                role="note"
                aria-label={t("workspace.pluginStore.catalogIncompatibleAria", { plugin: entry.displayName, version: entry.latest.version })}
                className="rounded-full bg-accent px-1.5 py-0.5 text-2xs text-destructive"
              >
                {t("workspace.pluginStore.catalogIncompatible")}
              </span>
            )}
          </span>
          {entry.description ? (
            <span className="mt-2 block text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{entry.description}</span>
          ) : null}
        </div>
      </div>
      <div className="mt-auto flex min-w-0 flex-wrap items-center gap-2 pl-[4.25rem] [&>button]:h-auto [&>button]:min-h-7 [&>button]:max-w-full [&>button]:whitespace-normal [&>button]:[overflow-wrap:anywhere]">
        <Button
          size="sm"
          variant="outline"
          // Not offered for a version this daemon could not load: the daemon refuses it at install
          // (`engine_admits`), so the button's only outcome would be that refusal.
          disabled={disabled || busy || upToDate || !compatible}
          aria-busy={busy}
          aria-label={t("workspace.pluginStore.catalogGetAria", { plugin: entry.displayName, version: entry.latest.version })}
          onClick={() => onGet(entry)}
        >
          {busy ? t("workspace.pluginStore.catalogGetting") : t("workspace.pluginStore.catalogGet")}
        </Button>
      </div>
    </li>
  );
}

export function PluginCatalogList({
  state,
  client,
  daemonVersion,
  installed,
  appInstalledIds,
  busyIds,
  disabled,
  query,
  onGet,
  children,
  emptyContent,
}: {
  state: CatalogState;
  client: RegistryClient | undefined;
  /**
   * What `engines.cadre` is matched against, or `undefined` where the client cannot know it — a
   * machine across a relay advertises no version. See `PluginStorePage` for the whole reasoning and
   * `enginesAdmit` for why absence admits rather than excludes.
   */
  daemonVersion: string | undefined;
  /** This machine's roster, which is how a row knows it is already here. */
  installed: readonly MachinePluginStateMsg[];
  appInstalledIds?: readonly string[];
  busyIds: ReadonlySet<string>;
  /** Whether this viewer may put anything on this machine at all. */
  disabled: boolean;
  /** What the Store's search box holds, so an empty result can name it. */
  query: string;
  onGet(entry: PluginCatalogEntryMsg): void;
  /** Loaded plugins render in the same list as registry-only packages. */
  children?: ReactNode;
  emptyContent?: ReactNode;
}) {
  const t = useT();
  const versionOf = new Map(
    installed
      .filter((plugin) => plugin.installed?.source === "registry")
      .map((plugin) => [plugin.manifest.id, plugin.installed?.version ?? plugin.manifest.version] as const),
  );
  const entries = state.kind === "ready" ? state.entries : [];
  const hasRows = Children.count(children) > 0 || entries.length > 0;

  return (
    <div className="grid gap-3">

      {/*
        One line for every way this can go wrong, and never a thrown error: `RegistryError` is a
        value, so the Installed list above keeps working while this says nothing is here. The three
        kinds share a sentence deliberately -- "offline", "refused" and "malformed" are different
        diagnoses of the same fact for the reader, and the detail is carried in the `title` for
        anyone who needs it.
      */}
      {/*
        Plain paragraphs, deliberately not `role="status"`. The Store already has one live region
        (the "no plugins match" line for the machine's own list), and a second on the same page
        announcing a background catalog read would interrupt a reader who is filtering the list they
        came for -- with news about a service they did not ask about.
      */}
      {state.kind === "failed" ? (
        <Tooltip label={state.error.message} anchorClassName="block min-w-0">
          <p data-testid="plugin-catalog-unreachable" className="text-sm text-muted-foreground">
            {t("workspace.pluginStore.catalogUnreachable")}
          </p>
        </Tooltip>
      ) : null}
      {state.kind === "loading" ? (
        <p data-testid="plugin-catalog-loading" className="text-sm text-muted-foreground">{t("workspace.pluginStore.catalogLoading")}</p>
      ) : null}
      {!hasRows && emptyContent !== undefined ? emptyContent : !hasRows && state.kind === "ready" ? (
        <p data-testid="plugin-catalog-empty" className="text-sm text-muted-foreground">
          {query.trim().length > 0
            ? t("workspace.pluginStore.catalogNoMatches", { query: query.trim() })
            : t("workspace.pluginStore.catalogEmpty")}
        </p>
      ) : null}

      {hasRows ? (
        <ul
          aria-label={t("workspace.page.pluginsTitle")}
          className="grid gap-x-8 gap-y-0 [grid-template-columns:repeat(auto-fit,minmax(min(100%,max(13rem,calc(50%_-_1rem))),1fr))]"
        >
          {children}
          {entries.map((entry) => (
            <CatalogRow
              key={entry.id}
              entry={entry}
              client={client}
              appInstalled={appInstalledIds?.includes(entry.id) ?? false}
              {...(versionOf.has(entry.id) ? { installedVersion: versionOf.get(entry.id) } : {})}
              compatible={enginesAdmit(entry.latest.engines.cadre, daemonVersion)}
              busy={busyIds.has(entry.id)}
              disabled={disabled}
              onGet={onGet}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}
