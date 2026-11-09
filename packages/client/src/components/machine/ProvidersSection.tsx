import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ExternalLink } from "lucide-react";
import {
  type CustomModelInput,
  type MachineModel,
  type MachineModelHarvest,
  type MachineProvider,
  type ProviderAuthMode,
  type ProviderExecutable,
  type ProviderExecutableMethod,
  type ProviderProfile,
  type Vendor,
  PROVIDERS,
  providerCan,
} from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { useT, type MessageKey } from "../../i18n/index.js";
import { FOCUS_RING } from "../ui/focus.js";
import { versionFor, type MachineProvidersSnapshot } from "../../store/controller.js";
import { useMachineWritable } from "../MachinePermissionIcon.js";
import { MachineAccessNotice } from "./MachineAccessNotice.js";
import { PathPicker } from "../PathPicker.js";
import { Trans } from "react-i18next";
import { useLocalDaemonControls } from "../../daemon/context.js";
import type { LocalDaemonControls } from "../../daemon/useLocalDaemon.js";
import { useLocalMachineId } from "../../store/localMachine.js";
import { DEFAULT_MODEL_ID, modelIdentity, modelIdentityOf, splitModifier } from "../modelIdentity.js";
import { endpointModelsOf, rememberEndpointModels, type EndpointModels } from "../useEndpointModels.js";
import { MODEL_SOURCE_TAGS, type ModelSourceTag } from "../modelSources.js";
import { modelFamily } from "../modelFamily.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Switch } from "../ui/switch.js";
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
import { cn } from "../../lib/utils.js";
import { ExperimentalBadge } from "../ExperimentalBadge.js";
import { EXPERIMENTAL_VENDORS, PROVIDER_VENDORS, VENDOR_LABELS } from "./sections.js";
import { EYEBROW, SECTION_LABEL } from "../ui/typography.js";
import { CodexDaemonRestart } from "./CodexDaemonRestart.js";
import { ProviderAccounts } from "./ProviderAccounts.js";
import { ProviderCliUpdate } from "./ProviderCliUpdate.js";
import { ConfigurationChoice } from "../settings/ConfigurationChoice.js";
import { ItemGroup } from "../ui/item.js";
import { ExecutablePathEditor } from "../settings/ExecutablePathEditor.js";
import { samePath } from "../settings/nodeSource.js";
import { usePlatform } from "../../platform/context.js";
import { PROVIDER_INSTALL_URLS, RECOMMENDED_CLI_VERSIONS, recommendsCliUpdate } from "./providerRecommendations.js";

/**
 * The three ways a session can authenticate, **in the order a person picks between them**: the file
 * the vendor already keeps, the login its CLI already has, then a configuration CADRE owns.
 *
 * Not the enum's order, and not a per-vendor list any more. Every agent is offered all three,
 * because a choice that is present on one page and absent from the next reads as a bug -- and where
 * one of them cannot work it is *disabled with the reason on the row*, which says strictly more than
 * hiding it. Gemini is the case: CADRE reads no gemini configuration, so `settings-file` there would
 * be `cli` under another name, and shipping that is the exact defect this change exists to end.
 */
const MODES: readonly ProviderAuthMode[] = ["cli", "profile"];

/**
 * Which vendors CADRE actually reads a settings file for.
 *
 * The client half of `cadred::providers::ProvidersStore::reads_a_settings_file`. Duplicated rather
 * than put on the wire because it is a fact about which files exist, not about a machine -- and the
 * daemon's copy is the one that decides, so a client that got this wrong would disable a working
 * choice or offer a dead one rather than break anything.
 */
const READS_A_SETTINGS_FILE = (vendor: Vendor): boolean => providerCan(vendor, "readsSettingsFile");

/** The label and hint for a mode CADRE knows. An unknown one is named as itself instead. */
const MODE_KEYS: Record<string, { label: MessageKey; hint: MessageKey }> = {
  cli: { label: "machine.providers.auth.modeCli", hint: "machine.providers.auth.modeCliHint" },
  "settings-file": {
    label: "machine.providers.auth.modeSettingsFile",
    hint: "machine.providers.auth.modeSettingsFileHint",
  },
  profile: { label: "machine.providers.auth.modeProfile", hint: "machine.providers.auth.modeProfileHint" },
};

/** The reference keys a daemon reports today. Anything else is rendered with its raw key. */
const REFERENCE_KEYS: Record<string, MessageKey> = {
  "account.email": "machine.providers.auth.keyAccountEmail",
  "account.name": "machine.providers.auth.keyAccountName",
  "account.organization": "machine.providers.auth.keyAccountOrganization",
  "provider.name": "machine.providers.auth.keyProviderName",
  "provider.baseUrl": "machine.providers.auth.keyProviderBaseUrl",
  "provider.envKey": "machine.providers.auth.keyProviderEnvKey",
};

/** What the read is currently telling us. `undefined` means "not answered yet". */
interface Loaded {
  snapshot: MachineProvidersSnapshot | undefined;
  error?: string;
}

/**
 * One model, as a person reads it: a complete id, every advertised string that folds into it, and
 * where CADRE learned about it.
 */
export interface ModelRow {
  /** The complete id, which is what the row is *called*. See `modelIdentity.ts` on why. */
  id: string;
  label: string;
  description?: string;
  /**
   * Every string the machine advertised that names this model — `["sonnet", "sonnet[1m]",
   * "claude-sonnet-5"]` on a live claude. **This is what a spawn would send**, and the reason the
   * complete id above is a display name rather than a rewrite.
   */
  advertisedIds: string[];
  /** The vendor's own command line named it — or a daemon too old to say which side did. */
  harvested: boolean;
  /**
   * The provider endpoint listed it when the machine refreshed (`origin: "endpoint"`). Drawn as
   * Upstream, beside the ids the profile's "Ask the endpoint" listed: it is the same endpoint.
   */
  probed: boolean;
  /** The user added it to `~/.cadre/config.json`. Mutually exclusive with the two above. */
  custom: boolean;
  /** The vendor offered a `[1m]` sibling of this model, so a 1M-context variant exists. */
  longContext: boolean;
}

/**
 * One vendor's advertised strings, folded into the models they actually name.
 *
 * # What this fixes
 *
 * **Measured, not assumed.** A real claude harvest returns `default`, `opus[1m]`, `sonnet`,
 * `sonnet[1m]`, `haiku`, and the endpoint lists complete ids beside them. One row per string would
 * be several rows per model, folded two different ways:
 *
 * - `opus[1m]` and the endpoint's `claude-opus-5-5` are one model under two spellings — an alias
 *   and what it runs. Only the CLI knows that, and says so (`MachineModel.resolvedModel`); CADRE
 *   keeps no table of its own (`modelIdentityOf`).
 * - `sonnet` and `sonnet[1m]` are one model under two *context windows*. `[1m]` is a **modifier**,
 *   so it belongs on a switch beside the composer rather than as a second row here.
 *
 * # Which side listed it
 *
 * A current daemon stamps `origin` on what the vendor reported — `cli` for the command line's own
 * list, `endpoint` for what the provider endpoint listed in a refresh — and that answer decides. A
 * row with no origin on such a daemon is the `default` row CADRE adds, which names no source, and
 * one whose origin this build does not know gets no source tag rather than a borrowed one. A daemon
 * that stamps nothing is an older one, whose list was only ever the command line's.
 */
export function modelRows(
  models: readonly MachineModel[],
  vendor: Vendor,
  // Kept for the callers: which vendors have answered no longer changes a row, now that CADRE adds
  // no rows of its own beside theirs.
  _harvest?: readonly MachineModelHarvest[],
): { offered: ModelRow[]; custom: ModelRow[] } {
  const stamped = models.some((model) => model.vendor === vendor && model.source !== "custom" && model.origin !== undefined);
  const offered: ModelRow[] = [];
  const custom: ModelRow[] = [];
  const byIdentity = new Map<string, ModelRow>();
  /**
   * Which rows are still wearing a label that came off a `[1m]` id.
   *
   * The vendor labels those "Sonnet (1M context)", and the row is the *model* rather than that
   * variant, so the first unmodified contribution's label supersedes it. Without this, folding
   * `sonnet[1m]` in first would leave a row called "Sonnet (1M context)" listing `claude-sonnet-5`.
   */
  const labelledByVariant = new Set<string>();

  for (const model of models) {
    if (model.vendor !== vendor) continue;
    if (model.source === "custom") {
      // Verbatim and apart. A custom id is what somebody typed, so it is neither resolved through
      // the alias table nor folded into anything: rewriting it would take away the decision.
      custom.push({
        id: model.id,
        label: model.label,
        ...(model.description === undefined ? {} : { description: model.description }),
        advertisedIds: [model.id],
        harvested: false,
        probed: false,
        custom: true,
        longContext: false,
      });
      continue;
    }
    const { identity, longContext } = modelIdentityOf(vendor, model);
    // Which side listed it, when the daemon says (see the header); an older daemon's list is the CLI's.
    const probed = model.origin === "endpoint";
    // `default` without an origin is the row CADRE adds, which no source listed — see `modelSourceTagOf`.
    const named = model.origin === "cli" || (!stamped && model.origin === undefined && model.id !== DEFAULT_MODEL_ID);
    const existing = byIdentity.get(identity);
    if (existing === undefined) {
      const row: ModelRow = {
        id: identity,
        label: model.label,
        ...(model.description === undefined ? {} : { description: model.description }),
        advertisedIds: [model.id],
        harvested: named,
        probed,
        custom: false,
        longContext,
      };
      byIdentity.set(identity, row);
      offered.push(row);
      if (longContext) labelledByVariant.add(identity);
      continue;
    }
    if (!longContext && labelledByVariant.delete(identity)) existing.label = model.label;
    existing.advertisedIds.push(model.id);
    existing.harvested ||= named;
    existing.probed ||= probed;
    // Any advertised sibling carrying the modifier makes the model a 1M one. Read off the vendor's
    // own answer rather than guessed: the CLI offered `[1m]` for opus and sonnet and **not** for
    // haiku, and `claude-haiku-4-5[1m]` would be an id nobody has ever served.
    existing.longContext ||= longContext;
    if (existing.description === undefined && model.description !== undefined) {
      existing.description = model.description;
    }
  }
  return { offered, custom };
}

/**
 * **The id to print on a row**: the CLI's alias and what it runs, when the row has an alias.
 *
 * A row is filed under the model an alias runs (`claude-opus-5-5`, the CLI's own answer), and the
 * alias (`opus[1m]`) is what a spawn sends and what a person knows the model by — so both are
 * printed, `opus[1m] → claude-opus-5-5`. A row with no alias (a complete id a source listed as is)
 * prints that id alone. Both strings are the vendor's; nothing here is guessed.
 */
export function shownModelId(_vendor: Vendor, row: ModelRow, _endpoint: EndpointModels): string {
  const alias = row.advertisedIds.find((id) => splitModifier(id).base !== row.id);
  return alias === undefined || row.id === DEFAULT_MODEL_ID ? row.id : `${alias} → ${row.id}`;
}

export { MODEL_SOURCE_TAGS, type ModelSourceTag } from "../modelSources.js";

/** The badge on a row naming another vendor's model (#1373). */
const FAMILY_BADGE_KEYS: Record<Vendor | "other", MessageKey> = {
  claude: "machine.providers.models.familyBadgeClaude",
  codex: "machine.providers.models.familyBadgeCodex",
  gemini: "machine.providers.models.familyBadgeGemini",
  other: "machine.providers.models.familyBadgeOther",
};

/** Each tag's chip text and tooltip. `upstream`'s tooltip names the endpoint, so it is built apart. */
const TAG_KEYS: Record<ModelSourceTag, { label: MessageKey; title: MessageKey }> = {
  cli: { label: "machine.providers.models.tagCli", title: "machine.providers.models.tagCliTitle" },
  upstream: { label: "machine.providers.models.tagUpstream", title: "machine.providers.models.tagUpstreamTitleBare" },
  custom: { label: "machine.providers.models.tagCustom", title: "machine.providers.models.tagCustomTitle" },
};

/** One row of the models list: a model, every source that names it, and the best name for it. */
export interface ModelEntry {
  /** The fold key, which is the complete id. See `modelIdentity.ts`. */
  key: string;
  /** The best name any source offers. See {@link bestModelLabel}. */
  label: string;
  /** The id printed beside the name. See {@link shownModelId} for a row the machine advertised. */
  shownId: string;
  description?: string;
  tags: ModelSourceTag[];
  longContext: boolean;
  /** The ids a person added that fold into this row — what Remove takes away. */
  customIds: string[];
}

interface NameCandidate {
  label: string;
  /** A name a person gave the model, which outranks every name a source reported. */
  mine?: boolean;
}

/** A label that is really a slug: lower case and no spaces, as an id or an alias is spelt. */
function idLike(label: string): boolean {
  return !/\s/u.test(label) && label === label.toLowerCase();
}

/**
 * **The best name for a model**, out of every name its sources offer.
 *
 * In order: a name a person gave it, because that is a decision; then a name that carries a version
 * (`Sonnet 5` over the CLI's `Sonnet`, which names the alias rather than the model); then any real
 * name; then the id. An endpoint lists bare ids, so without this a model the endpoint listed and the
 * CLI labelled would be called by whichever source happened to arrive first.
 *
 * `candidates` is in preference order already, so a tie keeps the earlier one.
 */
export function bestModelLabel(candidates: readonly NameCandidate[], fallback: string): string {
  const rank = ({ label, mine }: NameCandidate): number => {
    if (mine === true) return 0;
    if (idLike(label)) return 3;
    return /\d/u.test(label) ? 1 : 2;
  };
  let best = { label: fallback, rank: 3 };
  for (const candidate of candidates) {
    const next = rank(candidate);
    if (next < best.rank) best = { label: candidate.label, rank: next };
  }
  return best.label;
}

/**
 * **Every source's models, folded into one tagged list.**
 *
 * {@link modelRows} has already folded what the *machine* advertises — the CLI's harvest and the
 * built-in floor. This adds the other two sources: the active profile's endpoint list (`upstream`)
 * and the ids a person added (`custom`). Both fold through the same identity, so `claude-sonnet-5`
 * listed by an endpoint lands on the row the CLI calls `sonnet` — the same corroboration
 * {@link shownModelId} already uses to name that row.
 *
 * The built-in table's label is offered as a name only for an id that literally *is* in the table.
 * Reaching it through the alias table would put a version on a row nothing has confirmed: the alias
 * table is a hypothesis (see {@link shownModelId}).
 */
export function modelEntries(
  vendor: Vendor,
  rows: ReturnType<typeof modelRows>,
  endpoint: EndpointModels,
): ModelEntry[] {
  const entries: ModelEntry[] = [];
  const byKey = new Map<string, { entry: ModelEntry; names: NameCandidate[] }>();
  const tag = (entry: ModelEntry, next: ModelSourceTag) => {
    if (!entry.tags.includes(next)) entry.tags.push(next);
  };

  for (const row of rows.offered) {
    const entry: ModelEntry = {
      key: row.id,
      label: row.label,
      shownId: shownModelId(vendor, row, endpoint),
      ...(row.description === undefined ? {} : { description: row.description }),
      tags: [],
      longContext: row.longContext,
      customIds: [],
    };
    if (row.harvested) tag(entry, "cli");
    if (row.probed) tag(entry, "upstream");
    entries.push(entry);
    byKey.set(row.id, { entry, names: [{ label: row.label }] });
  }

  const fold = (id: string, source: ModelSourceTag, names: NameCandidate[]): ModelEntry => {
    const { identity, longContext } = modelIdentity(vendor, id);
    const key = id === DEFAULT_MODEL_ID ? id : identity;
    let found = byKey.get(key);
    if (found === undefined) {
      found = { entry: { key, label: id, shownId: id, tags: [], longContext: false, customIds: [] }, names: [] };
      entries.push(found.entry);
      byKey.set(key, found);
    }
    tag(found.entry, source);
    // A `[1m]` id from any source says the 1M variant exists, not only one the CLI reported.
    found.entry.longContext ||= longContext;
    found.names.push(...names);
    return found.entry;
  };

  for (const id of endpoint.served ?? []) fold(id, "upstream", []);
  for (const row of rows.custom) {
    // A custom row whose label is its id was given no name, and the id is not a name to prefer.
    const entry = fold(row.id, "custom", row.label === row.id ? [] : [{ label: row.label, mine: true }]);
    entry.customIds.push(row.id);
  }

  for (const { entry, names } of byKey.values()) {
    entry.label = bestModelLabel(names, entry.shownId);
    entry.tags.sort((a, b) => MODEL_SOURCE_TAGS.indexOf(a) - MODEL_SOURCE_TAGS.indexOf(b));
  }
  return entries;
}

/**
 * What to say about the last harvest, or `undefined` when it succeeded and there is nothing to say.
 *
 * **Three silences, three sentences**, which is the whole point of `MachineModelHarvest` and the lie
 * this page finally stops telling. The field absent means *this daemon does not report harvest
 * state*; a vendor absent from a present array means *no harvest has been attempted*; a vendor
 * present with a non-`ok` outcome means *one was attempted and it failed*. Before this they were
 * rendered identically, as "Nothing harvested yet…", which is false in two of the three cases.
 */
export function harvestNotice(
  harvest: readonly MachineModelHarvest[] | undefined,
  vendor: Vendor,
): { key: MessageKey; outcome?: string; detail?: string } | undefined {
  if (harvest === undefined) return { key: "machine.providers.models.harvestUnknown" };
  const entry = harvest.find((row) => row.vendor === vendor);
  if (entry === undefined) return { key: "machine.providers.models.harvestNever" };
  const detail = entry.detail;
  switch (entry.outcome) {
    case "ok":
      return undefined;
    case "empty":
      return { key: "machine.providers.models.harvestEmpty", detail };
    case "timed-out":
      return { key: "machine.providers.models.harvestTimedOut", detail };
    case "vendor-error":
      return { key: "machine.providers.models.harvestVendorError", detail };
    case "unsupported":
      return { key: "machine.providers.models.harvestUnsupported", detail };
    default:
      // An outcome a newer daemon invented. Named rather than swallowed: the *attempt* is the part
      // that carries meaning, and "it failed, and here is what it called the failure" is strictly
      // more than this page could say before.
      return { key: "machine.providers.models.harvestOther", outcome: entry.outcome, detail };
  }
}

/**
 * "How this machine signs in to each agent, and what that gets you" -- the Providers page.
 *
 * It replaces the Models page rather than sitting beside it, because a model list is not a setting
 * of its own: **which ids work is a property of the endpoint**, not of the machine. Measured on
 * 2026-08-25 against a proxy `ANTHROPIC_BASE_URL`: `claude-fable-5` worked, `claude-opus-4-8` was
 * rejected as "may not exist or you may not have access", and so was `sonnet` -- an id the vendor's
 * own menu had offered seconds earlier. So auth comes first on each tab and models come second,
 * under it, with the endpoint named.
 *
 * # The rule this page keeps
 *
 * **CADRE reads vendor configuration and never writes it.** The read-only card at the top of each
 * tab is a display of `~/.claude.json` or `~/.codex/config.toml`; every editable control below it
 * writes only to CADRE's own `~/.cadre/providers.json`. The two reasons are in
 * `crates/cadred/src/providers.rs`, and the fence is a test there rather than a promise here.
 *
 * # What a write costs
 *
 * Every write is a **whole-list replace** of one vendor's configuration, because that is the
 * command's contract rather than a simplification here -- the file is hand-editable and a relay may
 * retry, so an incremental edit could double an entry and a replace cannot.
 *
 * The cost of a replace is that one built from the list this page last read would drop a change a
 * second editor made in between. **Neither half pays it now.** The models write carries
 * `modelVersions`' token for that vendor (#370) and the auth write carries `providerVersions`'
 * (#419); the daemon refuses rather than overwriting something that has moved, and this page
 * re-reads after any failed write so the refusal is recoverable. Convergence is still what makes the
 * accepted case agree -- the daemon answers a write with the state *after* it, and that answer
 * replaces the whole page state.
 *
 * The token is the one field that does not round-trip, and it must not: the read shape has no
 * `token` at all, so a profile sent back without one keeps whatever the machine stored.
 */
export function ProvidersSection(props: { machineId: string; machineName: string; vendor?: Vendor; routeNonce?: number; probePending?: boolean }) {
  const [selectedVendor, setSelectedVendor] = useState<Vendor>();
  const [selectedProfileId, setSelectedProfileId] = useState<string>();
  const [listVersion, setListVersion] = useState(0);
  const previousRouteVendor = useRef(props.vendor);
  const previousRouteNonce = useRef(props.routeNonce);
  if (previousRouteVendor.current !== props.vendor || previousRouteNonce.current !== props.routeNonce) {
    previousRouteVendor.current = props.vendor;
    previousRouteNonce.current = props.routeNonce;
    // A same-machine settings request can move from a provider detail page back to the list
    // without remounting this component. Drop the old local destination before rendering again.
    setSelectedVendor(props.vendor);
    setSelectedProfileId(undefined);
  }
  if (props.vendor === undefined && selectedVendor === undefined) {
    return (
      <ProviderList
        key={listVersion}
        machineId={props.machineId}
        machineName={props.machineName}
        onSelect={(vendor, profileId) => {
          setSelectedVendor(vendor);
          setSelectedProfileId(profileId);
        }}
      />
    );
  }
  const vendor = props.vendor ?? selectedVendor!;
  return (
    <ProviderDetail
      {...props}
      vendor={vendor}
      profileId={selectedProfileId}
      onBack={props.vendor === undefined ? () => {
        setSelectedVendor(undefined);
        setSelectedProfileId(undefined);
        setListVersion((value) => value + 1);
      } : undefined}
    />
  );
}

function ProviderList({
  machineId,
  machineName,
  onSelect,
}: {
  machineId: string;
  machineName: string;
  onSelect: (vendor: Vendor, profileId?: string) => void;
}) {
  const t = useT();
  const controller = useController();
  const online = useSessionState((s) => s.machines.get(machineId)?.online !== false);
  const [snapshot, setSnapshot] = useState<MachineProvidersSnapshot>();
  const [error, setError] = useState<string>();
  const read = useCallback(() => {
    if (!online) return;
    setError(undefined);
    void controller.readMachineProviders(machineId)
      .then(setSnapshot)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, [controller, machineId, online]);
  useEffect(() => {
    read();
  }, [read]);

  if (!online) {
    return <p className="text-xs text-muted-foreground">{t("machine.providers.offline", { machine: machineName })}</p>;
  }
  if (snapshot === undefined) {
    return error === undefined ? (
      <p role="status" className="text-xs text-muted-foreground">{t("machine.providers.loading")}</p>
    ) : (
      <div role="alert" className="flex flex-col items-start gap-2">
        <p className="text-xs text-destructive">{t("machine.providers.readFailed", { message: error })}</p>
        <Button variant="outline" size="sm" onClick={read}>{t("machine.providers.retry")}</Button>
      </div>
    );
  }

  type ProviderListRow = {
    vendor: Vendor;
    id: string;
    title: string;
    profile?: ProviderProfile;
  };
  const rows: ProviderListRow[] = PROVIDER_VENDORS.flatMap((vendor): ProviderListRow[] => {
    const provider = snapshot.providers.find((entry) => entry.vendor === vendor);
    const profiles = provider?.profiles ?? [];
    return profiles.length > 0
      ? profiles.map((profile) => ({ vendor, id: profile.id, title: profile.name, profile }))
      : [{ vendor, id: `${vendor}:default`, title: VENDOR_LABELS[vendor], profile: undefined }];
  });

  return (
    <div className="flex flex-col gap-4 text-sm" data-testid="provider-list">
      <div>
        <h2 className="text-base font-semibold">{t("machine.providers.listHeading")}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t("machine.providers.listLead", { machine: machineName })}</p>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {rows.map((row) => (
          <button
            key={`${row.vendor}:${row.id}`}
            type="button"
            className="flex min-w-0 flex-col items-start gap-1 rounded-md border border-divider px-3 py-3 text-left hover:bg-accent"
            onClick={() => onSelect(row.vendor, row.profile?.id)}
          >
            <span className="flex min-w-0 w-full items-center justify-between gap-2 font-medium">
              <span className="truncate">{row.title}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{VENDOR_LABELS[row.vendor]}</span>
            </span>
            <span className="text-xs text-muted-foreground">
              {row.profile === undefined
                ? t("machine.providers.listConfigure")
                : row.profile.baseUrl ?? t("machine.providers.listDefaultEndpoint")}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

function ProviderDetail(props: {
  machineId: string;
  machineName: string;
  vendor: Vendor;
  profileId?: string;
  probePending?: boolean;
  onBack?: () => void;
}) {
  const vendor = props.vendor;
  const plugin = useSessionState((s) => s.machines.get(props.machineId)?.plugins?.find((p) => p.manifest.id === `cadre.${vendor}`));
  const controller = useController();
  const writable = useMachineWritable(props.machineId);
  const online = useSessionState((s) => s.machines.get(props.machineId)?.online !== false);
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!plugin || plugin.enabled) return <EnabledProvidersSection {...props} />;
  return <div className="flex flex-col gap-2 text-sm">
    {props.onBack ? <Button variant="ghost" size="sm" className="self-start" onClick={props.onBack}><ArrowLeft aria-hidden />{t("machine.providers.listBack")}</Button> : null}
    <div className="flex min-w-0 flex-wrap items-center gap-3">
      <span>{t("machine.providers.pluginOff", { vendor: VENDOR_LABELS[vendor] })}</span>
      <Button variant="outline" size="sm" disabled={busy || !writable || !online} onClick={() => {
        setBusy(true);
        setError(undefined);
        void controller.setMachinePluginEnabled(props.machineId, plugin.manifest.id, true)
          .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
          .finally(() => setBusy(false));
      }}>{t("machine.providers.enablePlugin")}</Button>
    </div>
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </div>;
}

function EnabledProvidersSection({
  machineId,
  machineName,
  vendor = "claude",
  profileId,
  probePending = false,
  onBack,
}: {
  machineId: string;
  machineName: string;
  /**
   * Which agent this page is about — **owned by the rail**, not by this component.
   *
   * It was `initialVendor` and a tab strip. The rail is now the navigation, so the selection lives
   * where the `aria-current` does; what stays here is the one thing the rail cannot own, which is
   * the read. This component is deliberately *not* remounted when the prop changes, so the whole
   * group costs one `machine.providers.read` — see `MachineSettingsModal`.
   */
  vendor?: Vendor;
  /** The profile card that opened this detail page, for visual focus only. */
  profileId?: string;
  /** A probe started by the caller; the shared Test control waits for it too. */
  probePending?: boolean;
  onBack?: () => void;
}) {
  const t = useT();
  const controller = useController();
  /**
   * Whether the *editing* half of this page is offered. The reading half always is: `read` access is
   * read access, and hiding the list would be a larger refusal than the one the relay made.
   *
   * The relay's own `write`, never a rule this component derives -- see {@link useMachineWritable}.
   */
  const writable = useMachineWritable(machineId);
  const online = useSessionState((s) => s.machines.get(machineId)?.online);
  /**
   * The daemon's own refusal of this vendor, when it made one (`daemon.info`'s `unavailable`; a
   * relay row does not carry it, and then this is `undefined` and nothing is drawn). The entry is
   * the store's own object, so the selector is reference-stable without a shallow compare.
   */
  const unavailable = useSessionState((s) =>
    s.machines.get(machineId)?.unavailable?.find((entry) => entry.vendor === vendor));
  /**
   * Offline only when the roster **says** offline. A machine the roster does not name at all is not
   * evidence of anything, so `undefined` is read as "ask and find out" -- the read has its own
   * timeout, which is a far better answer than a refusal based on a row that may not have arrived.
   */
  const offline = online === false;

  const [loaded, setLoaded] = useState<Loaded>({ snapshot: undefined });
  /**
   * One flag for the whole page rather than one per vendor, and that is the conservative reading of
   * a whole-list replace: each write is computed from the state currently on screen, so two in
   * flight at once would both be built from the pre-write state and the second would undo the first.
   */
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | undefined>();
  /** Guards a `setState` after unmount and -- more importantly -- a *stale* one. */
  const generation = useRef(0);

  /**
   * Read the page, **keeping what is on screen while the answer is out**.
   *
   * It used to blank the snapshot first, so every re-read — the one after Refresh, after a failed
   * write — swapped the whole page for "Loading…" and back. The page shrank to one line under the
   * reader, the scroll container clamped to the top, and they lost their place every time. Only a
   * different machine, or a read that fails, starts from nothing; see the effect below.
   */
  const read = useCallback(() => {
    if (offline) return;
    const mine = ++generation.current;
    setLoaded((current) => ({ snapshot: current.snapshot }));
    void controller
      .readMachineProviders(machineId)
      .then((snapshot) => {
        if (generation.current === mine) setLoaded({ snapshot });
      })
      .catch((err: unknown) => {
        if (generation.current !== mine) return;
        // A failed read does replace the page: what is on screen is the state a refused write
        // disagreed with, and leaving it up would invite a retry carrying the same stale token.
        setLoaded({ snapshot: undefined, error: err instanceof Error ? err.message : String(err) });
      });
  }, [controller, machineId, offline]);

  /** Another machine's answer is not this one's, so a change of machine does start from nothing. */
  useEffect(() => {
    setLoaded({ snapshot: undefined });
  }, [machineId]);

  useEffect(() => {
    read();
    // Invalidate whatever is in flight on the way out, so a late answer cannot write into an
    // unmounted component.
    return () => {
      generation.current += 1;
    };
  }, [read]);

  const snapshot = loaded.snapshot;

  /*
    **Re-read when this machine's daemon is a new boot** — after the variable method's restart link,
    or any other restart. The variable is read from the daemon's environment, which only a new
    process can change, so the page's old answer ("not set") is exactly the thing a restart exists to
    replace. Keyed on the boot nonce rather than on the click, so a restart from Settings or the
    command line refreshes the page too. Only for this box: the nonce is a loopback fact.
  */
  const localDaemon = useLocalDaemonControls();
  const localMachineId = useLocalMachineId();
  const boot = localMachineId === machineId ? localDaemon.status?.info?.nonce : undefined;
  const seenBoot = useRef(boot);
  useEffect(() => {
    if (boot === undefined) return;
    if (seenBoot.current === undefined || seenBoot.current === boot) {
      seenBoot.current = boot;
      return;
    }
    seenBoot.current = boot;
    /*
      **Retried, because the nonce can arrive before the transport can carry a read.** The status
      poll sees the new process on the loopback socket, which says nothing about the client's own
      connection to it — that is still re-establishing, and `readMachineProviders` *rejects* when
      there is no connection rather than queueing. One attempt would therefore leave the page on a
      load error after exactly the restart this exists to follow. A bounded retry, and it stops the
      moment a read is answered.
    */
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = (): void => {
      attempts += 1;
      const mine = ++generation.current;
      void controller
        .readMachineProviders(machineId)
        .then((snapshot) => {
          if (generation.current === mine) setLoaded({ snapshot });
        })
        .catch((err: unknown) => {
          if (attempts >= RESTART_READ_ATTEMPTS) {
            if (generation.current === mine) {
              setLoaded({
                snapshot: undefined,
                error: err instanceof Error ? err.message : String(err),
              });
            }
            return;
          }
          timer = setTimeout(attempt, RESTART_READ_INTERVAL_MS);
        });
    };
    timer = setTimeout(attempt, RESTART_READ_INTERVAL_MS);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [boot, controller, machineId]);

  /** Which vendor's harvest is running, so one button spins and the others only disable. */
  const [refreshing, setRefreshing] = useState<Vendor | undefined>();
  /**
   * Vendors this mount has already harvested unasked, so the automatic one fires **once**.
   *
   * A ref and not state: it must not re-render, and more to the point it must be read by the effect
   * *in the same tick it is written*. Without it the loop is real rather than theoretical — a
   * refresh that files no outcome leaves the harvest entry absent, which is the very condition that
   * triggered it, so the page would harvest, re-read, see "never" again and harvest for ever. A
   * machine with no `claude` installed is exactly that case.
   */
  const harvested = useRef<Set<string>>(new Set());
  useEffect(() => {
    harvested.current = new Set();
  }, [machineId]);

  const refreshModels = useCallback(
    async (vendor: Vendor) => {
      setRefreshing(vendor);
      setNotice(undefined);
      try {
        await controller.refreshMachineModels(machineId, vendor);
        // Re-read rather than trusting the refresh's own snapshot: this page is driven by
        // `machine.providers.read`, which carries the model advertisement *and* the auth state the
        // list is a consequence of. Taking the models from one answer and the rest from another is
        // how the two come to describe different instants.
        read();
      } catch (err: unknown) {
        setNotice(err instanceof Error ? err.message : String(err));
      } finally {
        setRefreshing(undefined);
      }
    },
    [controller, machineId, read],
  );

  /*
    **The harvest nobody asked for, and the only case that earns one.**

    `harvestNever` means the daemon has attempted no harvest for this vendor *at all* — which after
    an upgrade is the ordinary state, because the catalog keys on the vendor binary's size and mtime
    and correctly drops its entry when `claude` updates itself in place. Nothing refills it until a
    session runs, so a reader who has just upgraded and opened this page is looking at the built-in
    floor with no indication that a better answer is one round trip away.

    Deliberately *not* fired for any other notice. `harvestEmpty`, `timed-out` and `vendor-error` all
    mean the daemon tried and has something to say, and repeating the attempt unasked would spend a
    vendor process to be told the same thing. Those get the button instead. `harvestUnknown` is an
    older daemon, which has no command to answer with.
  */
  useEffect(() => {
    if (snapshot === undefined || offline || refreshing !== undefined) return;
    /*
      **This section's own vendor, and nothing else.** The first version of this looped over every
      vendor CADRE reads a settings file for, and a test caught what that means: this component is
      rendered per vendor (`vendor` is a prop), so the loop harvested `codex` and `gemini` while the
      reader was looking at claude — two vendor processes for lists that are not on screen, from a
      page nobody asked anything of.
    */
    if (harvested.current.has(vendor)) return;
    if (harvestNotice(snapshot.harvest, vendor)?.key !== "machine.providers.models.harvestNever") {
      return;
    }
    harvested.current.add(vendor);
    void refreshModels(vendor);
  }, [snapshot, offline, refreshing, refreshModels, vendor]);

  /*
    **Hand every reading to the pickers** (#454), and from one place rather than at each of the four
    that settle a snapshot.

    The composers name a model from the *active profile's* endpoint list, and that list moves under
    them here: a profile added, the active one changed, "Ask the endpoint" pressed again. Their cache
    is keyed by machine and could not tell, so a menu behind this modal would have gone on confirming
    a complete id from a gateway the next session will not use — worse than stale, because it is a
    naming claim. (Raised by an independent review, which was right that the first version's
    "confined to a second line" reasoning missed the difference.)

    A push rather than an invalidation: this page has just read the file, so re-asking the machine
    would be a slower route to a fact the window already holds.
  */
  useEffect(() => {
    if (snapshot !== undefined) rememberEndpointModels(machineId, snapshot);
  }, [machineId, snapshot]);

  /**
   * Adopt a snapshot a child settled — today, the answer to a **Test** press.
   *
   * Deliberately **not** behind the `generation` guard the read and write paths use. Those guard
   * against an *older* answer landing after a newer request; a probe's reply is by construction the
   * newest reading of the file, because the daemon files its verdicts and then reads. Guarding it
   * would mean a Test pressed while a routine re-read was in flight silently discarded the verdict
   * the reader had just paid for.
   *
   * The push to the pickers happens by way of the effect above rather than here: one place settles a
   * snapshot for this page and one place hands it on, so a future third caller cannot forget the
   * second half.
   */
  const settle = useCallback((next: MachineProvidersSnapshot) => setLoaded({ snapshot: next }), []);

  const writeModels = useCallback(
    async (forVendor: Vendor, models: readonly CustomModelInput[], defaultModel?: string) => {
      // Belt as well as braces, the same guard `LocalFoldersSection.add` carries: every control that
      // reaches this is disabled, so arriving here means an access answer changed under a form that
      // was already open.
      if (!writable) return;
      setNotice(undefined);
      setBusy(true);
      const mine = ++generation.current;
      /*
        **The token that came with the list this replace was computed from** (#370).

        Without it the daemon writes unconditionally and the second of two people editing one
        machine silently drops the first one's addition. With it that write is refused, and the
        `catch` below re-reads — which is what makes the refusal recoverable rather than a state a
        page can never get out of: the next attempt is computed from, and carries the token of, what
        the machine actually holds.

        `undefined` against a daemon older than the field, which then behaves exactly as it did
        before it existed.
      */
      const expected = versionFor(loaded.snapshot?.modelVersions, forVendor);
      try {
        const written = await controller.writeMachineModels(machineId, forVendor, models, expected, defaultModel);
        // The daemon's answer, not the `ids` that were sent: it drops a custom id the vendor already
        // reported, so echoing the request would show a row the machine does not hold. The auth half
        // is untouched by a models write, so it is carried over rather than re-read.
        if (generation.current === mine) {
          setLoaded((current) =>
            current.snapshot === undefined
              ? current
              : {
                  snapshot: {
                    ...current.snapshot,
                    models: written.models,
                    // Carried across with the list, or the next edit on this page would echo the
                    // token of the state this write replaced and be refused by its own predecessor.
                    modelVersions: written.modelVersions,
                    // The same reasoning one field along: the token above covers the default too, so
                    // showing the pre-write selection beside the post-write token would let the next
                    // edit send a value the machine has already superseded.
                    modelDefaults: written.modelDefaults,
                  },
                },
          );
        }
      } catch (err) {
        if (generation.current === mine) {
          setNotice(
            t("machine.providers.models.writeFailed", {
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        }
        /*
          **Re-read after any failed write**, and unconditionally rather than only on a conflict.

          A refusal is the daemon saying the page is looking at a list the machine no longer holds,
          so leaving that list on screen would show the user the state their edit was rejected for
          disagreeing with — and every retry from it would carry the same stale token and be refused
          again. Not narrowed to the conflict because nothing on the wire distinguishes one refusal
          from another (they are all `session.event{kind: error}` with a sentence), and re-reading
          after a permission refusal or an unwritable file costs one round trip and tells the truth
          either way.

          After the notice, deliberately: `read` bumps the generation, which the guard above reads.
        */
        read();
      } finally {
        // Unconditionally and **outside** the generation guard, on purpose: `busy` is a local latch
        // on the controls rather than data from the daemon, so skipping the reset when a newer
        // operation has claimed the generation would leave it stuck at `true` with nothing left to
        // clear it, and the page would be silently read-only until the modal was reopened.
        setBusy(false);
      }
    },
    [writable, controller, machineId, t, loaded.snapshot?.modelVersions, read],
  );

  const writeProviders = useCallback(
    async (forVendor: Vendor, config: Parameters<typeof controller.writeMachineProviders>[2]) => {
      if (!writable) return;
      setNotice(undefined);
      setBusy(true);
      const mine = ++generation.current;
      /*
        **The token that came with the configuration this replace was computed from** (#419).

        The models half's argument, one step worse: without it the daemon writes unconditionally and
        the second of two people editing one machine drops the first one's profile — and the
        credential in it, which does not read as a lost edit but as auth that stopped working. With
        it that write is refused and the `catch` re-reads, so the next attempt is computed from, and
        carries the token of, what the machine actually holds.

        `undefined` against a daemon older than the field, which then behaves exactly as it did
        before it existed.
      */
      const expected = versionFor(loaded.snapshot?.providerVersions, forVendor);
      try {
        const next = await controller.writeMachineProviders(machineId, forVendor, config, expected);
        if (generation.current === mine) setLoaded({ snapshot: next });
      } catch (err) {
        if (generation.current === mine) {
          setNotice(
            t("machine.providers.auth.saveFailed", {
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        }
        // Re-read after any failed write, for the reason `writeModels` states in full: a page left
        // holding the configuration its edit was refused for disagreeing with would send the same
        // stale token on every retry. After the notice, deliberately — `read` bumps the generation.
        read();
      } finally {
        setBusy(false);
      }
    },
    [writable, controller, machineId, t, loaded.snapshot?.providerVersions, read],
  );

  const writeExecutable = useCallback(
    async (forVendor: Vendor, choice: { method: ProviderExecutableMethod; path?: string }) => {
      if (!writable) return;
      setNotice(undefined);
      setBusy(true);
      const mine = ++generation.current;
      // The token the choice on screen came with, so a second editor's change is refused rather
      // than overwritten — the same rule every other write on this page keeps.
      const expected = loaded.snapshot?.providers.find((entry) => entry.vendor === forVendor)?.executable
        ?.configVersion;
      try {
        const next = await controller.writeMachineProviderExecutable(machineId, forVendor, choice, expected);
        if (generation.current === mine) setLoaded({ snapshot: next });
      } catch (err) {
        if (generation.current === mine) {
          setNotice(
            t("machine.providers.executable.saveFailed", {
              vendor: VENDOR_LABELS[forVendor],
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        }
        read();
      } finally {
        setBusy(false);
      }
    },
    [writable, controller, machineId, t, loaded.snapshot, read],
  );

  /** The owner's progress-summaries switch (#1034): Claude only, off unless turned on. */
  const writeProgressSummaries = useCallback(
    async (enabled: boolean) => {
      const write = controller.writeMachineProviderProgressSummaries;
      if (!writable || write === undefined) return;
      setNotice(undefined);
      setBusy(true);
      const mine = ++generation.current;
      try {
        const next = await write.call(controller, machineId, vendor, enabled);
        if (generation.current === mine) setLoaded({ snapshot: next });
      } catch (err) {
        if (generation.current === mine) {
          setNotice(
            t("machine.providers.progressSummaries.saveFailed", {
              message: err instanceof Error ? err.message : String(err),
            }),
          );
          // A write whose answer never came may still have landed: re-read rather than leave the
          // switch saying off while the machine pays for summaries.
          read();
        }
      } finally {
        setBusy(false);
      }
    },
    [writable, controller, machineId, vendor, t, read],
  );
  const progressSummaries = snapshot?.providers.find((entry) => entry.vendor === vendor)?.progressSummaries;

  const executable = snapshot?.providers.find((entry) => entry.vendor === vendor)?.executable;
  /*
    **Re-read while the machine is still dating what it found.** The daemon answers this page
    synchronously from a memo and runs `--version` in the background on a miss, so a freshly chosen
    path is `unverified` with nothing read for the ~100ms that takes. A handful of quiet re-reads
    turns that into the real verdict without a button; bounded, because a program that never
    answers is reported as `unverified` for good and must not be polled for ever.
  */
  const checks = useRef(0);
  const stillChecking = executableStillChecking(executable);
  /*
    **Keyed on the program being dated**, so picking another path restarts the allowance rather than
    inheriting an exhausted one and leaving "Checking…" on screen until something else re-reads.
  */
  const checkingFor = `${vendor}/${executable?.path ?? ""}`;
  useEffect(() => {
    if (!stillChecking) {
      checks.current = 0;
      return;
    }
    if (checks.current >= 8 || busy) return;
    const timer = setTimeout(() => {
      checks.current += 1;
      /*
        **Guarded by the same generation the writes use.** A poll is dispatched while the reader may
        be changing the method, and the daemon answers commands in the order it receives them — so
        an unguarded reply could land *after* a write's and put the pre-write method back on screen,
        which would then send a stale token on the next save and be refused.
      */
      const mine = generation.current;
      void controller
        .readMachineProviders(machineId)
        .then((next) => {
          if (generation.current !== mine) return;
          setLoaded((current) => (current.snapshot === undefined ? current : { snapshot: next }));
        })
        .catch(() => undefined);
    }, 750);
    return () => clearTimeout(timer);
  }, [stillChecking, checkingFor, snapshot, busy, controller, machineId]);

  if (offline) {
    return (
      <div className="flex flex-col gap-4 text-sm">
        <p className="text-xs text-muted-foreground">{t("machine.providers.lead", { machine: machineName })}</p>
        <p role="status" className="text-xs text-muted-foreground">
          {t("machine.providers.offline", { machine: machineName })}
        </p>
      </div>
    );
  }

  const executableControls = <>
    <ExecutableSection key={`${machineId}:${vendor}`} vendor={vendor} machineId={machineId} machineName={machineName}
      executable={executable}
      supportsChoices={snapshot?.providers.some((entry) => entry.executable?.method !== undefined) ?? false}
      busy={busy} readOnly={!writable} onWrite={writeExecutable} onUpdated={() => read()} />
    {providerCan(vendor, "appServerRestart") ? <CodexDaemonRestart key={machineId} machineId={machineId}
      disabled={busy || !writable || executableBlocksPage(executable) || stillChecking} /> : null}
  </>;

  return (
    <div className="flex flex-col gap-4 text-sm" data-testid="provider-settings">
      {onBack ? (
        <Button variant="ghost" size="sm" className="self-start" onClick={onBack}>
          <ArrowLeft aria-hidden />{t("machine.providers.listBack")}
        </Button>
      ) : null}
      <div className="flex flex-col text-xs text-muted-foreground">
        <p>{t("machine.providers.lead", { machine: machineName })}</p>
        {/* #752: Claude and Codex are the alpha's agents. Said on the page itself, not only by the
            chip in the rail, because this is where somebody sets Gemini up and then relies on it. */}
        {EXPERIMENTAL_VENDORS.has(vendor) ? (
          <p className="mt-1 flex items-center gap-1.5">
            <ExperimentalBadge />
            <span>{t("machine.providers.experimentalVendor", { vendor: VENDOR_LABELS[vendor] })}</span>
          </p>
        ) : null}
        {/* Once for the whole page when none of it can be changed: a greyed-out control with no
            sentence beside it reads as a bug rather than as a permission. */}
        <MachineAccessNotice machineId={machineId} />
      </div>

      {/*
        **The machine refused this vendor, said at the top of its own page** (#1366). The rest of
        the page can look healthy while the vendor is refused: an installer that shipped without the
        Claude host still finds the `claude` CLI, its sign-in and its models, so every section below
        read fine and nothing said why the new-chat picker would not offer Claude. The sentence is
        the daemon's, and it names the fix.
      */}
      {unavailable !== undefined ? (
        <div role="alert" aria-label={t("machine.providers.unavailableAria", { vendor: VENDOR_LABELS[vendor] })}
          className="flex flex-col gap-1 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs">
          <p className="font-medium text-warn">
            {t("machine.providers.unavailableTitle", { vendor: VENDOR_LABELS[vendor], machine: machineName })}
          </p>
          <p className="text-foreground">{unavailable.reason}</p>
        </div>
      ) : null}

      {snapshot === undefined ? (
        loaded.error === undefined ? (
          <p role="status" className="text-xs text-muted-foreground">
            {t("machine.providers.loading")}
          </p>
        ) : (
          /*
            A failed read, with the daemon's own sentence and the likeliest cause named. The retry is
            here rather than only in the modal's close-and-reopen, because the commonest failure is a
            timeout and a timeout is exactly the thing worth trying once more.
          */
          <div role="alert" className="flex flex-col items-start gap-1">
            <p className="text-xs text-destructive">{t("machine.providers.readFailed", { message: loaded.error })}</p>
            <p className="text-xs text-muted-foreground">{t("machine.providers.readFailedHint")}</p>
            <Button variant="outline" size="sm" onClick={() => read()}>
              {t("machine.providers.retry")}
            </Button>
          </div>
        )
      ) : (
        /*
          **Two sections, in this order: auth, then models.** Which ids work is a property of the
          endpoint rather than of the machine (measured -- see this component's header), so the model
          list is a consequence of the auth above it and reads as one.
        */
        <div className="flex flex-col gap-5">
          {/*
            **Which binary, and which build** — first on the page, above the auth it is the subject
            of. Everything below describes how *this* program signs in, and a reader who has several
            `claude` installations (or has just upgraded one) cannot tell which from anything else
            here. See `ProviderExecutable`.
          */}
          {executableControls}
          {/*
            **Nothing below is shown until there is a program to describe.** Auth and models are
            properties of the CLI this machine launches, so with none found they would be settings
            for nothing — and a person would configure a login, press Test, and meet the missing
            executable as a failed turn instead of as the one thing to fix. See
            `executableBlocksPage` for why `unverified` does not count.
          */}
          {executableBlocksPage(executable) ? (
            <p role="status" className="text-xs text-muted-foreground">
              {t("machine.providers.executable.configureFirst", { vendor: VENDOR_LABELS[vendor] })}
            </p>
          ) : (
          <>
          {(vendor === "claude" || vendor === "codex") && <ProviderAccounts machineId={machineId} machineName={machineName} vendor={vendor} />}
          <AuthGroup
            vendor={vendor}
            machineId={machineId}
            machineName={machineName}
            provider={snapshot.providers.find((entry) => entry.vendor === vendor)}
            focusedProfileId={profileId}
            busy={busy}
            readOnly={!writable}
            probePending={probePending}
            onNotice={setNotice}
            // The page's own snapshot, replaced wholesale — the verdicts land on it beside every
            // other vendor's, so the panel that did not probe reads the same frame as the one that
            // did. `settle` is what a write's answer goes through too.
            onProbed={settle}
            onWrite={writeProviders}
          />
          <ModelsGroup
            vendor={vendor}
            machineId={machineId}
            machineName={machineName}
            rows={modelRows(snapshot.models, vendor, snapshot.harvest)}
            /*
              The list the *auth* half above stored, reused rather than re-fetched: this page already
              holds the snapshot, so naming a row from the endpoint costs nothing here. See
              `shownModelId`, and `useEndpointModels` for the one condition under which a profile's
              list is allowed to speak for a session at all.
            */
            endpoint={endpointModelsOf(snapshot, vendor)}
            /*
              `""` for a machine with no default for this vendor **and** for a daemon too old to
              have the field, which are the same thing as far as this control is concerned: neither
              has one, and the row that says so is the one it lands on. The distinction matters on
              the *write* — an older daemon simply ignores `defaultModel` — and nothing here can
              improve on that by rendering it differently.
            */
            defaultModel={
              snapshot.modelDefaults?.find((entry) => entry.vendor === vendor)?.modelId ?? ""
            }
            notice={harvestNotice(snapshot.harvest, vendor)}
            onRefresh={() => refreshModels(vendor)}
            refreshing={refreshing === vendor}
            busy={busy}
            readOnly={!writable}
            onNotice={setNotice}
            onWrite={writeModels}
          />
          </>
          )}
          {progressSummaries !== undefined && controller.writeMachineProviderProgressSummaries !== undefined ? (
            <div className="flex flex-col gap-1">
              <label className="flex items-center gap-3 text-xs">
                <Switch checked={progressSummaries} disabled={busy || !writable}
                  aria-label={t("machine.providers.progressSummaries.aria")}
                  onCheckedChange={(enabled) => void writeProgressSummaries(enabled)} />
                <span className="font-medium">{t("machine.providers.progressSummaries.label")}</span>
              </label>
              <p className="text-xs text-muted-foreground">{t("machine.providers.progressSummaries.hint")}</p>
            </div>
          ) : null}
        </div>
      )}

      {notice ? (
        <p role="status" className="text-xs text-destructive">
          {notice}
        </p>
      ) : null}
    </div>
  );
}

/**
 * **The command each vendor is started with**, as a person would type it. Untranslated: it is a
 * program name, and the placeholder and hint are about finding exactly this string.
 */
const VENDOR_COMMANDS: Record<Vendor, string> = {
  claude: PROVIDERS.claude.executable.command,
  codex: PROVIDERS.codex.executable.command,
  gemini: PROVIDERS.gemini.executable.command,
};

/** How many times the post-restart re-read is retried, and how long it waits between tries. */
const RESTART_READ_ATTEMPTS = 6;
const RESTART_READ_INTERVAL_MS = 500;

/** The three methods, in the order a person picks between them: the default, then the explicit two. */
const METHODS: readonly ProviderExecutableMethod[] = ["auto", "path"];

/**
 * A `Map`, deliberately not an object literal: the key is whatever method a newer daemon sends, and
 * a literal would answer `"toString"` or `"constructor"` with a function rather than `undefined` —
 * so an unknown method named like an `Object.prototype` member would render as a crash instead of as
 * its own word.
 */
const METHOD_KEYS = new Map<string, { label: MessageKey; hint: MessageKey }>([
  ["auto", { label: "machine.providers.executable.methodAuto", hint: "machine.providers.executable.methodAutoHint" }],
  ["path", { label: "machine.providers.executable.methodPath", hint: "machine.providers.executable.methodPathHint" }],
  ["env", { label: "machine.providers.executable.methodEnv", hint: "machine.providers.executable.methodEnvHint" }],
]);

/**
 * **Whether the rest of the page is hidden until the executable is fixed.**
 *
 * Only on the daemon's word that nothing usable was found — `missing`, or `rejected` because
 * `--version` failed outright. Never on `unverified`, which the daemon uses for exactly the cases a
 * correct CLI can be in (not asked yet, slow, a reworded banner): hiding auth there would lock a
 * person out of a working program. An older daemon sends no `state`, and the only fact it offers is
 * whether a path resolved; a daemon older than the whole field hides nothing, because it says
 * nothing.
 */
export function executableBlocksPage(executable: ProviderExecutable | undefined): boolean {
  if (executable === undefined) return false;
  if (executable.state === undefined) return executable.path === undefined;
  return executable.state === "missing" || executable.state === "rejected";
}

/**
 * Whether the daemon has yet to run `--version` on what it found, so a re-read will say more.
 *
 * Its own wire state rather than a shape read off the other fields: an accepted-but-undated program
 * and one whose `--version` timed out are both "unverified", and only the first one is worth polling.
 * An older daemon sends no `state` at all and this is `false` for it, which is right — nothing about
 * it is going to change on a re-read.
 */
export function executableStillChecking(executable: ProviderExecutable | undefined): boolean {
  return executable?.state === "checking";
}

/**
 * **"Executable / CLI" — which program this machine launches for one vendor, and how it is found.**
 *
 * # Why it is first on the page
 *
 * Because nothing else here identifies what is being configured, and because nothing else here can
 * work without it. `claude` **updates itself in place** and a machine may carry several
 * installations, so "which one, which build" is the question a reader asks first — and when the
 * answer is "none", the auth and models below it describe a program that is not there. So this
 * section decides whether they are shown at all (see {@link executableBlocksPage}).
 *
 * # Three methods, picked like an auth mode
 *
 * The same radio list the auth modes use, so the two choices on this page read as one kind of thing:
 *
 * - **Auto-detect** searches `PATH`, and ignores `CADRE_*_PATH` — choosing it means *search*;
 * - **Path** launches one file, typed or chosen with {@link PathPicker};
 * - **Environment variable** launches what the daemon's `CADRE_*_PATH` names, and only that.
 *
 * `PathPicker` rather than a native dialog because it browses **the machine being configured**,
 * over the protocol. A native dialog would browse the computer this window runs on, which for a
 * machine reached over the relay is the wrong filesystem entirely.
 *
 * # What it says about what was found
 *
 * The daemon's verdict, which is deliberately one-sided (`ProviderExecutableState`): refused only on
 * evidence no genuine CLI can produce, accepted otherwise. The identity doubt — the program names
 * neither the vendor in its banner nor in its file name — arrives as `warning` and is shown as one,
 * beside a program that is still used.
 *
 * # An older daemon
 *
 * No `method` anywhere in the response means a daemon that predates the choice: no radios.
 * A capable daemon can omit one vendor's executable; offer its choices with no selection until
 * the machine reports its current method, so an undetected vendor can still receive a manual path.
 */
function ExecutableSection({
  vendor,
  machineId,
  machineName,
  executable,
  supportsChoices,
  busy,
  readOnly,
  onWrite,
  onUpdated,
}: {
  vendor: Vendor;
  machineId: string;
  machineName: string;
  executable: ProviderExecutable | undefined;
  supportsChoices: boolean;
  busy: boolean;
  readOnly: boolean;
  /** After an in-place CLI update, so the page re-reads the version it reports. */
  onUpdated?: () => void;
  onWrite: (forVendor: Vendor, choice: { method: ProviderExecutableMethod; path?: string }) => Promise<void>;
}) {
  const t = useT();
  const platform = usePlatform();
  const [installError, setInstallError] = useState<string>();
  const label = VENDOR_LABELS[vendor];
  const command = VENDOR_COMMANDS[vendor];
  const [path, setPath] = useState(executable?.configuredPath ?? executable?.path ?? "");
  const [browsing, setBrowsing] = useState(false);
  const stored = executable?.configuredPath ?? "";
  /*
    The path draft the reader has selected or edited but not yet committed. `undefined` follows
    the machine's choice; `"path"` keeps the draft selected until it is applied.
  */
  const [pendingMethod, setPendingMethod] = useState<string | undefined>(undefined);
  // Refresh stored paths without overwriting a draft kept open after a refused write.
  useEffect(() => {
    if (pendingMethod !== "path") setPath(stored || executable?.path || "");
  }, [stored, executable?.path, vendor, pendingMethod]);
  const restartable = useRestartableDaemon(machineId);

  // Do not infer a stored method when the machine has not reported one.
  const method = executable?.method;
  const trimmed = path.trim();
  const locked = busy || readOnly;
  const pathStyle = useSessionState((state) => state.machines.get(machineId)?.pathStyle);
  const pathVersion = executable?.path && samePath(trimmed, executable.path, pathStyle) ? executable.version : undefined;

  useEffect(() => {
    if (method === "path" && trimmed === stored) setPendingMethod(undefined);
  }, [method, trimmed, stored]);

  return (
    <section className="flex flex-col gap-2">
      {executable ? <ExecutableStatus vendor={vendor} executable={executable} /> : null}
      {/* The update control on the recommendation's line, above the warning that prompts it: the
          warning reads as the reason, and the action sits where the eye already is. */}
      <div className="flex items-center justify-between gap-3">
        <p className="min-w-0 text-xs text-muted-foreground">{t("machine.providers.executable.recommended", { version: RECOMMENDED_CLI_VERSIONS[vendor] })}</p>
        {/*
          With a CLI found and an update command to run, the vendor updates itself in place, after a
          confirmation listing everything it will close. Otherwise -- nothing installed, no update
          command (Gemini), or no permission to change this machine -- the install page, as before.
        */}
        {executable?.path && PROVIDERS[vendor].cliUpdate !== undefined && !readOnly ? (
          <ProviderCliUpdate machineId={machineId} machineName={machineName} vendor={vendor} disabled={busy} onUpdated={onUpdated} />
        ) : (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => {
            setInstallError(undefined);
            void platform.openExternal(PROVIDER_INSTALL_URLS[vendor]).catch((cause: unknown) => setInstallError(String(cause)));
          }}><ExternalLink aria-hidden />{t(executable?.path ? "machine.providers.executable.update" : "workspace.home.install", { vendor: label })}</Button>
        )}
      </div>
      {recommendsCliUpdate(vendor, executable?.version) ? <p role="status" className="text-xs text-warn">{t("machine.providers.executable.updateRecommended", { vendor: label, current: executable?.version ?? "", version: RECOMMENDED_CLI_VERSIONS[vendor] })}</p> : null}
      <h4 className={SECTION_LABEL}>{t("machine.providers.executable.heading")}</h4>

      {!supportsChoices ? null : (
        <ItemGroup
          role="radiogroup"
          aria-label={t("machine.providers.executable.methodAria", { vendor: label })}
          className="gap-1"
        >
          {[...METHODS, ...(method === undefined || METHODS.includes(method) ? [] : [method])].map((candidate) => {
            const keys = METHOD_KEYS.get(candidate);
            const name =
              keys === undefined
                ? t("machine.providers.executable.methodUnknown", { method: candidate })
                : t(keys.label);
            const envName = executable?.envVar ?? `CADRE_${vendor.toUpperCase()}_PATH`;
            const hint =
              keys === undefined ? null : t(keys.hint, { command, name: envName });
            return (
                <ConfigurationChoice
                    key={candidate}
                    name={`provider-executable-${vendor}`}
                    value={candidate}
                    title={name}
                    titleHint={candidate === "path" ? hint ?? undefined : undefined}
                    detail={candidate === method && executable?.path ? <span className="block truncate font-mono" title={executable.path}>{executable.version ? `v${executable.version} · ` : ""}{executable.path}</span> : hint ?? undefined}
                    editor={candidate === "path" ? (
                      <ExecutablePathEditor
                        version={pathVersion}
                        path={path}
                        disabled={locked}
                        pathLabel={t("machine.providers.executable.pathAria", { vendor: label })}
                        placeholder={t("machine.providers.executable.pathPlaceholder", { command })}
                        browseLabel={t("machine.providers.executable.browseAria", { vendor: label })}
                        browseTitle={t("machine.providers.executable.browse")}
                        onChange={(value) => {
                          setPath(value);
                          setPendingMethod("path");
                        }}
                        onCommit={() => {
                          if (trimmed === stored && method === "path" && pendingMethod === undefined) return;
                          void onWrite(vendor, { method: "path", path: trimmed });
                        }}
                        onBrowse={() => setBrowsing(true)}
                      />
                    ) : undefined}
                    checked={pendingMethod === undefined ? candidate === method : candidate === pendingMethod}
                    /*
                      Refused rather than hidden, as the auth modes refuse theirs: an unknown method
                      cannot be *chosen* from here, only shown as current; and the variable method
                      with the variable unset would commit a choice that finds nothing — the sentence
                      under the row says so and what to do, which a missing row could not.
                    */
                    disabled={
                      locked
                      || keys === undefined
                      || (candidate === "env" && executable?.envValue === undefined && method !== "env")
                    }
                    onChange={() => {
                      /*
                        Path is the one method that **is not committed by choosing it**. It needs a
                        file that has not been named yet, and committing "path" with none would send
                        the daemon a method it cannot resolve — which hides auth and models, and stops
                        new sessions, until somebody finishes the form. So the draft is selected here and the
                        commit is Enter or the picker (see `pendingMethod`).
                      */
                      if (candidate === "path") {
                        setPath((current) => current || executable?.path || "");
                        setPendingMethod("path");
                        return;
                      }
                      setPendingMethod(undefined);
                      void onWrite(vendor, { method: candidate });
                    }}
                />
            );
          })}
        </ItemGroup>
      )}

      {executable?.envVar ? <p className="break-all text-xs text-muted-foreground">{executable.envValue === undefined
        ? t(restartable === undefined ? "machine.providers.executable.methodEnvUnset" : "machine.providers.executable.methodEnvUnsetHere", { name: executable.envVar })
        : t("machine.providers.executable.methodEnvValue", { name: executable.envVar, value: executable.envValue })}</p> : null}
      {method === "env" && pendingMethod === undefined && restartable !== undefined ? <DaemonRestartLine daemon={restartable} /> : null}
      {installError ? <p role="alert" className="text-xs text-destructive">{installError}</p> : null}

      {browsing ? (
        <PathPicker
          machineId={machineId}
          machineName={machineName}
          select="file"
          {...(trimmed === "" ? {} : { initialPath: trimmed })}
          onSelect={(chosen) => {
            setBrowsing(false);
            /*
              A picked file is **used at once**, unlike a typed one. Browsing to a file and pressing
              Select is already the deliberate act — asking for a second confirmation would be the
              only thing between the person and the answer to "is this the right program?", which
              the daemon gives in the reply.
            */
            setPath(chosen);
            setPendingMethod("path");
            void onWrite(vendor, { method: "path", path: chosen });
          }}
          onCancel={() => setBrowsing(false)}
        />
      ) : null}
    </section>
  );
}

/**
 * **This machine's own daemon, when this page is about it and the app can restart it** — else
 * `undefined`, and the page offers no link.
 *
 * Three conditions, each a reason the link would otherwise lie:
 *
 * - **the page is about this box.** Restart is `cadre daemon restart`, a loopback control of the
 *   process on the computer this window runs on. Offered on a remote machine's page it would restart
 *   *this* daemon and leave the machine being configured exactly as it was. `useLocalMachineId`
 *   answers conservatively — a missing link on a multi-bound box is the smaller wrong.
 * - **the platform has one to manage** (`available`), which the web build does not.
 * - **it is running** — or is being restarted from here. "Restart" with nothing running is an
 *   instruction nobody can follow; the start control lives in Settings › Connection. The exception is
 *   our own restart in flight, during which the daemon is briefly *not* running: dropping the line
 *   then would unmount "Restarting…" and swap the sentence above back to its long form, which reads as
 *   though the restart had failed.
 */
function useRestartableDaemon(machineId: string): LocalDaemonControls | undefined {
  const daemon = useLocalDaemonControls();
  const localMachineId = useLocalMachineId();
  if (!daemon.available || localMachineId === undefined || localMachineId !== machineId) return undefined;
  if (daemon.status?.state !== "running" && daemon.busy !== "restart") return undefined;
  return daemon;
}

/**
 * The variable method's "restart the daemon" link, and the confirmation it opens.
 *
 * **Why a restart is needed at all:** the daemon reads `CADRE_*_PATH` from its own environment,
 * which is fixed when the process starts — so setting or changing the variable does nothing until
 * the daemon is started again.
 *
 * **And what a restart from here can and cannot deliver**, which the copy says out loud: the new
 * daemon is spawned by `cadre daemon restart`, which inherits *the app's* environment
 * (`crates/cadre-cli/src/control.rs`, `spawn_detached`, adds only `CADRE_STARTED_BY`). An app opened
 * from the Dock or the Start menu never reads a shell's rc files, so a variable exported in a
 * terminal after launch does not reach it — the app has to be started with the variable too. That
 * is why the page re-reads afterwards (see `ProvidersSection`) and shows what the new daemon actually
 * has, instead of assuming the value arrived.
 *
 * **Why it confirms, when Settings › Connection's Restart does not:** a link inside a sentence is
 * far easier to hit by accident than a labelled button in a panel about the daemon, and a restart
 * ends every session the daemon is running. So it asks, with the count in front of the reader — the
 * rule `restartCost` states for `DaemonUpdateNotice`: a reported zero is up to one poll old, so even
 * "nothing is running" is shown and confirmed rather than skipped.
 */
function DaemonRestartLine({ daemon }: { daemon: LocalDaemonControls }) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const restarting = daemon.busy === "restart";
  const link = useRef<HTMLButtonElement | null>(null);
  /*
    **A new boot closes the prompt.** The daemon can be restarted from Settings or the command line
    while this is open, and a confirmation left over from that would ask about a restart that has
    already happened — ending sessions the reader has no reason to expect.
  */
  const boot = daemon.status?.info?.nonce;
  useEffect(() => {
    if (!confirming) return;
    setConfirming(false);
    link.current?.focus();
    // Only the nonce: the other fields move on every poll, and this must not toggle on them.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the boot nonce, see above
  }, [boot]);
  if (restarting) {
    // `tabIndex={-1}` and focused, because the button that was just pressed is gone: without this a
    // keyboard reader is returned to the top of the document.
    return (
      <p
        role="status"
        tabIndex={-1}
        ref={(node) => node?.focus()}
        className="-mt-1 pl-5 text-xs text-muted-foreground"
      >
        {t("machine.providers.executable.restarting")}
      </p>
    );
  }
  const running = daemon.status?.info?.activeSessions;
  return (
    <div className="-mt-1 flex flex-col gap-1 pl-5 text-xs text-muted-foreground">
      <p>
        <Trans
          i18nKey="machine.providers.executable.methodEnvRestart"
          components={{
            // No `aria-label`: the visible words are the name, which is what voice control matches
            // on (WCAG 2.5.3). The link's position in the sentence is the context, and `aria-expanded`
            // says whether the confirmation below it is open.
            restart: (
              <button
                type="button"
                ref={link}
                aria-expanded={confirming}
                disabled={daemon.busy !== null}
                className={cn("underline underline-offset-2 hover:text-foreground", FOCUS_RING)}
                onClick={() => setConfirming((open) => !open)}
              />
            ),
          }}
        />
      </p>
      {confirming ? (
        <div
          role="group"
          aria-label={t("machine.providers.executable.restartConfirmAria")}
          className="flex flex-wrap items-center gap-2"
        >
          <span>
            {running === undefined
              ? t("machine.providers.executable.restartConfirmUnknown")
              : running === 0
                ? t("machine.providers.executable.restartConfirmNone")
                : t("machine.providers.executable.restartConfirmKnown", { count: running })}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={daemon.busy !== null}
            onClick={() => {
              // Nothing focuses the "Restarting…" line here: the daemon is still up, so the busy
              // branch does not render yet and the button would vanish into an empty frame.
              setConfirming(false);
              daemon.restart();
            }}
          >
            {t("machine.providers.executable.restartConfirm")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setConfirming(false);
              link.current?.focus();
            }}
          >
            {t("machine.providers.executable.restartCancel")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * What the chosen method found: the path and build, or why there is nothing usable.
 *
 * The card that used to be the whole section. The path is `break-all` with the full string on
 * `title`, because a Windows npm path is longer than this column and the interesting half is the end.
 */
function ExecutableStatus({ vendor, executable }: { vendor: Vendor; executable: ProviderExecutable }) {
  const t = useT();
  const label = VENDOR_LABELS[vendor];
  const blocked = executableBlocksPage(executable);
  const rejected = executable.state === "rejected";
  return (
    <div
      role={blocked ? "alert" : undefined}
      className={cn("flex min-w-0 flex-col gap-1 border-t border-divider pt-3", blocked && "text-destructive")}
      data-testid="provider-executable-status"
    >
      {executable.path === undefined ? (
        <p className="text-xs text-destructive">{t("machine.providers.executable.notFound", { vendor: label })}</p>
      ) : (
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="min-w-0 flex-1 break-all font-mono text-xs" title={executable.path}>
            {executable.path}
          </span>
          {executable.version === undefined ? (
            executableStillChecking(executable) ? (
              <span className="shrink-0 text-2xs text-muted-foreground">
                {t("machine.providers.executable.checking")}
              </span>
            ) : null
          ) : (
            <span className="shrink-0 text-2xs text-muted-foreground" title={executable.raw}>
              {t("machine.providers.executable.version", { version: executable.version })}
            </span>
          )}
        </div>
      )}
      {/* The `--version` line verbatim where it says more than the number — `claude` names the
          product in it — and only when it is not simply the version repeated. */}
      {executable.raw !== undefined && executable.version === undefined ? (
        <p className="truncate text-xs text-muted-foreground" title={executable.raw}>
          {executable.raw}
        </p>
      ) : null}
      {rejected ? (
        <p className="text-xs text-destructive">
          {t("machine.providers.executable.rejected", { vendor: label, detail: executable.detail ?? "" })}
        </p>
      ) : executable.detail === undefined || executableStillChecking(executable) ? null : (
        <p className={cn("text-xs", blocked ? "text-destructive" : "text-muted-foreground")}>
          {executable.detail}
        </p>
      )}
      {executable.state === "unverified" && !executableStillChecking(executable) ? (
        <p className="text-xs text-muted-foreground">{t("machine.providers.executable.unverified")}</p>
      ) : null}
      {executable.warning === undefined ? null : (
        <p className="text-xs text-warn">{executable.warning}</p>
      )}
    </div>
  );
}

/** One vendor's auth: what its CLI already has, how sessions authenticate, and CADRE's profiles. */
function AuthGroup({
  vendor,
  machineId,
  machineName,
  provider,
  focusedProfileId,
  busy,
  readOnly,
  probePending,
  onNotice,
  onProbed,
  onWrite,
}: {
  vendor: Vendor;
  /** Which machine sends the discovery request. It leaves *that* machine, never this app. */
  machineId: string;
  machineName: string;
  /** Absent when a daemon answered with no row for this vendor. Read as "nothing configured". */
  provider: MachineProvider | undefined;
  focusedProfileId?: string;
  busy: boolean;
  readOnly: boolean;
  probePending: boolean;
  onNotice: (message: string | undefined) => void;
  /**
   * A probe settled and this is what the machine now says.
   *
   * Handed up rather than held here because the verdict lands on the *page's* snapshot: every other
   * vendor's panel reads from it, and a copy kept in this component would leave the page showing one
   * vendor's fresh answer beside a stale reading of the rest.
   */
  onProbed: (snapshot: MachineProvidersSnapshot) => void;
  onWrite: (
    vendor: Vendor,
    config: { mode: ProviderAuthMode; activeProfileId?: string; profiles: readonly ProviderProfile[] },
  ) => Promise<void>;
}) {
  const t = useT();
  const controller = useController();
  const label = VENDOR_LABELS[vendor];
  const mode = provider?.mode ?? "cli";
  const profiles = useMemo(() => provider?.profiles ?? [], [provider]);
  const activeProfileId = provider?.activeProfileId;
  const [draft, setDraft] = useState({ name: "", baseUrl: "", token: "", models: "" });
  /**
   * The add form is **behind a disclosure**, and that is a layout decision with a reason: four
   * fields, a button and two hints are about 110px, and the page is 560px tall with an auth card, a
   * mode list and three model groups to fit into it. Left open by default, the *models* half -- and
   * with it gemini's "this list can never be harvested" sentence, the one thing on this page a
   * reader has to be told -- sits below the fold on every tab. Measured, in the screenshots.
   */
  const [adding, setAdding] = useState(false);
  /**
   * Which profile's endpoint is being asked right now, or `undefined` for none (#450).
   *
   * Per profile rather than a page-wide flag like `busy`, because the wait is **seconds against
   * somebody else's gateway** rather than a local round trip: greying out the whole page for it
   * would be indistinguishable from the page having broken. The other rows stay usable, which is
   * exactly the "background with the page usable" this feature is allowed to be.
   */
  const [asking, setAsking] = useState<string | undefined>();
  /**
   * Is a turn being spent on **this vendor** right now?
   *
   * Per vendor rather than the page-wide `busy`, for the reason {@link asking} is per profile: the
   * wait is seconds against a vendor CLI, and greying the whole page out for it would be
   * indistinguishable from the page having broken.
   */
  const [probing, setProbing] = useState(false);
  const test = useCallback(async () => {
    setProbing(true);
    onNotice(undefined);
    try {
      // `force`, always. A Test that answered from the daemon's cache would report the verdict the
      // reader is disputing without having re-tested — which is the one thing this button must not
      // do. `vendors` names this one, so pressing Test on Codex does not bill the reader for Claude.
      const snapshot = await controller.probeMachineProviders(machineId, {
        vendors: [vendor],
        force: true,
      });
      // The page adopts it, and the page's own effect is what hands it to every mounted picker — so
      // the new-chat menu's gate moves with this button rather than waiting for its own next read.
      onProbed(snapshot);
    } catch (error) {
      onNotice(
        t("machine.providers.auth.testFailed", {
          vendor: label,
          detail: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      // Unconditionally: a latch left set by a failure would leave the button dead for the rest of
      // the page's life, which is the state a reader most wants to retry from.
      setProbing(false);
    }
  }, [controller, label, machineId, onNotice, onProbed, t, vendor]);
  /**
   * What the last endpoint said, on the row that was asked.
   *
   * **Its own state rather than the page-wide `onNotice`**, and that is a correction rather than a
   * preference: the success path immediately issues a write, and `writeProviders` clears the page
   * notice on the way in — so a report filed through `onNotice` was erased by the very write it had
   * just described. Keeping it here also puts the sentence beside the profile it is about, which a
   * page with three profiles needs.
   */
  const [report, setReport] = useState<{ profileId: string; text: string; failed: boolean } | undefined>();

  /**
   * Every write resends the whole profile list -- **without tokens**, which is exactly what the
   * absent-means-keep rule on `ProviderProfileInput` exists for. This page has never held a secret,
   * so it could not send one back even if the shape allowed it.
   */
  const send = (next: {
    mode?: ProviderAuthMode;
    activeProfileId?: string;
    profiles?: readonly ProviderProfile[];
  }) => {
    const list = next.profiles ?? profiles;
    let chosen = next.activeProfileId ?? activeProfileId;
    const wanted = next.mode ?? mode;
    /*
      **Choosing `profile` chooses a profile**, in the same write.

      Reachable and easy: add the first profile while still on CLI login, then pick "CADRE profile".
      Without this the machine stores `mode: profile` with no selection — a state nobody asked for,
      that names nothing, and that the page can only render as a mode pointing at emptiness. The
      first profile is the only defensible default, and it is the one the user just created.
      (Raised by an independent review.)
    */
    if (wanted === "profile" && (chosen === undefined || !list.some((profile) => profile.id === chosen))) {
      chosen = list.find((profile) => supplies(profile))?.id;
    }
    void onWrite(vendor, {
      mode: wanted,
      ...(chosen === undefined || chosen === "" ? {} : { activeProfileId: chosen }),
      profiles: list,
    });
  };

  /**
   * **Ask one profile's endpoint what it serves, then store what it said** (#450).
   *
   * # Two round trips, and the split is the design rather than an accident
   *
   * The discovery command is **read-only**: the daemon fetches and reports, and this then stores
   * the ids with an ordinary `machine.providers.write` through {@link send} — which carries
   * `expectedVersion` like every other write on this page. So #419's compare-and-swap remains the
   * only thing that ever writes a profile, there is no second concurrency mechanism, and a fetch
   * that fails writes nothing because the second trip never happens.
   *
   * # It **replaces** the profile's list rather than merging into it
   *
   * The field answers *"what does this endpoint serve"*, and the endpoint has just answered it. A
   * merge would keep ids the endpoint has stopped serving for as long as anyone looked, which is
   * the exact defect `BUILTIN_MODELS` documents about suppressing only id collisions — a second
   * unaccountable catalogue rather than a report. The button says "Ask the endpoint" and the
   * paragraph above it says what comes back, so replacing is what a person asked for.
   *
   * Note what this does **not** touch: the machine's `models` advertisement, its custom ids and its
   * default are all a different setting on a different file, and none of them moves. A discovered
   * list is a fact about an endpoint; those are facts about a machine.
   */
  const askEndpoint = (profile: ProviderProfile) => {
    // Belt as well as braces, the same guard `writeModels` carries and with the same caveat: the
    // button's `disabled` reads the same `readOnly` in the same render, so nothing in the DOM can
    // reach this line — a mutation removing it survives the suite, and that is reported rather than
    // papered over with a test that calls the handler directly. It stays because the daemon refuses
    // a non-owner anyway and a control that *asks* and is refused is worse than one that does not.
    if (readOnly) return;
    onNotice(undefined);
    setReport(undefined);
    setAsking(profile.id);
    void controller
      .discoverProviderModels(machineId, vendor, profile.id)
      .then((found) => {
        setReport({
          profileId: profile.id,
          failed: false,
          text:
            found.reported > found.modelIds.length
              ? t("machine.providers.auth.discoveredTruncated", {
                  endpoint: found.endpoint,
                  reported: found.reported,
                  count: found.modelIds.length,
                })
              : t("machine.providers.auth.discovered", {
                  endpoint: found.endpoint,
                  count: found.modelIds.length,
                }),
        });
        send({
          profiles: profiles.map((other) =>
            other.id === profile.id ? { ...other, models: [...found.modelIds] } : other,
          ),
        });
      })
      .catch((err: unknown) => {
        // The daemon's own sentence, which names the failure mode and never the credential. Led
        // with "Nothing was stored", because the one thing a person needs to know about a failed
        // discovery is that their profile is exactly as they left it.
        setReport({
          profileId: profile.id,
          failed: true,
          text: t("machine.providers.auth.discoverFailed", {
            message: err instanceof Error ? err.message : String(err),
          }),
        });
      })
      .finally(() => {
        // Unconditional, for the reason `writeModels` resets `busy` unconditionally: this is a
        // local latch on one control, and leaving it set would make that row permanently unusable
        // with nothing left to clear it.
        setAsking(undefined);
      });
  };

  const addProfile = () => {
    const name = draft.name.trim() || `${label} ${profiles.length + 1}`;
    if (profiles.some((profile) => profile.name === name)) {
      onNotice(t("machine.providers.auth.duplicate", { vendor: label, name }));
      return;
    }
    onNotice(undefined);
    // The id is minted here and never shown: `activeProfileId` points at it, so it has to survive a
    // rename, which a name-derived id could not.
    const id = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const token = draft.token;
    const added: ProviderProfile = {
      id,
      name,
      ...(draft.baseUrl.trim() === "" ? {} : { baseUrl: draft.baseUrl.trim() }),
      hasToken: token !== "",
      models: draft.models
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ""),
    };
    setDraft({ name: "", baseUrl: "", token: "", models: "" });
    // The one place a token is ever sent, and it is sent once: the answer carries `hasToken` back
    // and nothing else, so this component never holds it again.
    void onWrite(vendor, {
      mode,
      ...(activeProfileId === undefined ? {} : { activeProfileId }),
      profiles: [...profiles, { ...added, ...(token === "" ? {} : { token }) }],
    });
  };

  // A mode a newer build wrote is offered *as well*, so selecting anything else does not silently
  // discard it and re-selecting it stays possible.
  const offered = MODES.includes(mode) ? MODES : [...MODES, mode];

  /*
    **Does the selected mode actually put a credential in a session's environment?**

    The two "In use" notes below used to be conditioned on the mode alone, which made them promises
    the machine could not keep: `settings-file` on a machine whose settings file holds no `env` block
    said sessions "take their endpoint and key" from a file that has neither, and `profile` with a
    profile carrying no URL and no token said the same of that. `session_env` returns an empty map in
    both, so the vendor signs in as itself and the note describes auth nobody uses — which is the
    reported defect wearing a different sentence.

    An **older daemon** reports no `settingsFile` at all, and there the note is kept: it was true
    often enough to ship, and silence about a mode that is probably working is the worse of the two
    wrong answers when the machine cannot be asked.
  */
  const fileSupplies = settingsFileSupplies(provider);
  const profileSupplies = supplies(activeProfileOf(provider));

  return (
    <section className="flex flex-col gap-3">
      <h4 className={SECTION_LABEL}>
        {t("machine.providers.auth.heading")}
      </h4>

      <div role="group" aria-label={t("machine.providers.auth.activeAria", { vendor: label })} className="flex flex-col gap-2">
        <p className={EYEBROW}>{t("machine.providers.auth.activeHeading", { vendor: label })}</p>
        <ActiveAuthCard vendor={vendor} provider={provider} mode={mode} />
        <ProbeRow vendor={vendor} provider={provider}
          busy={probing || probePending || provider?.probe?.state === "probing"}
          {...(readOnly ? {} : { onTest: () => void test() })} />
      </div>

      <ItemGroup
        role="radiogroup"
        aria-label={t("machine.providers.auth.modeAria", { vendor: label })}
        className="gap-1"
      >
        {offered.map((candidate) => {
          const keys = MODE_KEYS[candidate];
          const name =
            keys === undefined ? t("machine.providers.auth.modeUnknown", { mode: candidate }) : t(keys.label);
          /*
            Two refusals, each offered-and-explained rather than hidden.

            - "CADRE config" with no profile to point at would store a mode that names nothing.
            - "Settings file" on a vendor CADRE reads no file for would store a mode that *does*
              nothing, which is worse: it is the no-op an independent review of #408 named, and the
              whole reason this page and `cadred::providers` were changed together. The daemon's copy
              of this table is `ProvidersStore::reads_a_settings_file`.
          */
          const blocked =
            (candidate === "profile" && !profiles.some(supplies)) ||
            (candidate === "settings-file" && !READS_A_SETTINGS_FILE(vendor));
          const blockedReason =
            candidate === "settings-file"
              ? t("machine.providers.auth.modeSettingsFileNone", { vendor: label })
              : t("machine.providers.auth.modeProfileNeedsOne");
          /*
            **The settings-file row names its file, by the path the daemon actually opened.**

            The hint used to end at "{{vendor}}'s own settings file", which asks somebody to trust a
            document they cannot identify — and for claude it is not the file named in the block
            above, because the reference is `~/.claude.json` and this mode reads
            `~/.claude/settings.json`. Reported rather than composed here: only the machine knows
            where its `$HOME` is, so a daemon too old to say falls back to the sentence that names
            no file rather than to a guess.
          */
          const paths = candidate === "settings-file" ? (provider?.settingsFile?.paths ?? []) : [];
          const hint =
            keys === undefined
              ? null
              : paths.length > 0
                ? t("machine.providers.auth.modeSettingsFileHintAt", {
                    vendor: label,
                    paths: paths.join(", "),
                    count: paths.length,
                  })
                : t(keys.hint, { vendor: label });
          return (
            <ConfigurationChoice
                key={candidate}
                name={`provider-mode-${vendor}`}
                value={candidate}
                title={name}
                detail={blocked ? blockedReason : hint ?? undefined}
                checked={candidate === mode}
                disabled={busy || readOnly || blocked}
                onChange={() => send({ mode: candidate })}
            />
          );
        })}
      </ItemGroup>


      <div className="flex flex-col gap-1">
        <p className={EYEBROW}>
          {t("machine.providers.auth.profilesHeading")}
        </p>
        {/* Only where it is about to be acted on. On a vendor with no profiles and the form shut
            it is a paragraph explaining a thing that is not on screen, and the space it costs is
            paid for by the models half of the page. */}
        {profiles.length === 0 && !adding ? null : (
          <p className="text-xs text-muted-foreground">{t("machine.providers.auth.profilesLead")}</p>
        )}
        {profiles.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t("machine.providers.auth.profilesEmpty", { vendor: label })}
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {profiles.map((profile) => (
              <li
                key={profile.id}
                data-focused={profile.id === focusedProfileId ? "true" : undefined}
                className={cn(
                  "flex flex-wrap items-center gap-2 rounded-md bg-accent px-2 py-1",
                  profile.id === focusedProfileId && "ring-1 ring-primary",
                )}
              >
                {/* One label around the radio and the profile it picks: the name was not a target. */}
                <label className="flex min-h-6 min-w-0 flex-1 cursor-pointer items-start gap-2">
                <input
                  type="radio"
                  name={`provider-profile-${vendor}`}
                  aria-label={t("machine.providers.auth.selectAria", { vendor: label, name: profile.name })}
                  checked={profile.id === activeProfileId}
                  disabled={busy || readOnly}
                  onChange={() => send({ activeProfileId: profile.id })}
                  className="mt-0.5"
                />
                <span className="min-w-0 flex-1">
                  <span className="block min-w-0 break-words font-medium">{profile.name}</span>
                  <span className="block min-w-0 break-all font-mono text-xs text-muted-foreground">{profile.baseUrl}</span>
                  <span className="block break-words text-xs text-muted-foreground">
                    {/* Whether a token is stored, which is the whole of what a client is told: the
                        secret itself has no field on the read shape at all. Its own element rather
                        than a sibling text node, so it is addressable on its own. */}
                    <span>
                      {profile.hasToken
                        ? t("machine.providers.auth.tokenSet")
                        : t("machine.providers.auth.tokenMissing")}
                    </span>
                    {" · "}
                    <span>
                      {profile.models.length === 0
                        ? t("machine.providers.auth.profileModelsNone")
                        : t("machine.providers.auth.profileModels", { models: profile.models.join(", ") })}
                    </span>
                  </span>
                </span>
                </label>
                {/*
                  **The one control on this page that leaves the machine** (#450). Offered per
                  profile because the endpoint is per profile, and disabled — with its reason on
                  the title — on a profile that names none: asking the vendor's own API instead
                  would be a request to a host nobody configured here.

                  Not disabled by `busy`, unlike its neighbours. `busy` latches while *this page*
                  writes, and a person who has just stored a profile should not have to wait a
                  round trip to ask it anything; the request is addressed to one profile and the
                  write it triggers goes through the same version-guarded path as any other.
                */}
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={readOnly || asking !== undefined || profile.baseUrl === undefined}
                  aria-describedby={profile.baseUrl === undefined ? `discover-why-${profile.id}` : undefined}
                  aria-label={t("machine.providers.auth.discoverAria", { name: profile.name })}
                  onClick={() => askEndpoint(profile)}
                >
                  {asking === profile.id
                    ? t("machine.providers.auth.discovering")
                    : t("machine.providers.auth.discover")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy || readOnly}
                  aria-label={t("machine.providers.auth.removeAria", { vendor: label, name: profile.name })}
                  onClick={() =>
                    // The whole list minus this one, which *is* the removal: the command replaces.
                    send({
                      profiles: profiles.filter((other) => other.id !== profile.id),
                      ...(profile.id === activeProfileId ? { activeProfileId: "" } : {}),
                    })
                  }
                >
                  {t("machine.providers.auth.remove")}
                </Button>
                {/* Said, not only hovered: a disabled Button takes neither pointer nor focus. */}
                {profile.baseUrl === undefined ? <p id={`discover-why-${profile.id}`} className="basis-full text-xs text-muted-foreground">{t("machine.providers.auth.discoverNeedsUrl")}</p> : null}
                {/*
                  **What the endpoint said, on the row that was asked.** `basis-full` so it wraps
                  onto its own line rather than squeezing the name and the URL beside it; `role`
                  differs by outcome because a failure is not a status update, and a page with three
                  profiles must be able to say which one declined.
                */}
                {report?.profileId === profile.id ? (
                  <span
                    role={report.failed ? "alert" : "status"}
                    className={cn("basis-full text-xs", report.failed ? "text-destructive" : "text-muted-foreground")}
                  >
                    {report.text}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {/*
          **What "Ask the endpoint" does, said where the buttons are** (#450), and only where one
          exists to press.

          Three facts none of which is visible from the button: the request leaves *the machine*
          rather than this app, it carries the token stored with that profile, and the answer is a
          report rather than a validation. The third is the same honesty the models half already
          carries about the harvest ("Nothing here has been checked against the endpoint above") --
          `set_model` answers success for an id no vendor serves, and an aggregating proxy may route
          one it never advertised, so the claim runs in both directions.
        */}
        {profiles.length === 0 ? null : (
          <p className="text-xs text-muted-foreground">
            {t("machine.providers.auth.discoverLead", { machine: machineName })}
          </p>
        )}
      </div>

      {adding ? null : (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          disabled={busy || readOnly}
          aria-label={t("machine.providers.auth.openFormAria", { vendor: label })}
          onClick={() => setAdding(true)}
        >
          {t("machine.providers.auth.addHeading")}
        </Button>
      )}

      <form
        className={cn("flex-col gap-1", adding ? "flex" : "hidden")}
        // Hidden with CSS rather than unmounted, so a half-typed profile survives a mode change and
        // so nothing here is *conditionally* labelled: the read-only case has to be able to prove
        // every field is disabled, and a field that does not exist proves nothing.
        aria-hidden={adding ? undefined : true}
        onSubmit={(event) => {
          event.preventDefault();
          addProfile();
        }}
      >
        <p className={EYEBROW}>
          {t("machine.providers.auth.addHeading")}
        </p>
        {/* Labelled fields: a placeholder alone vanished once the field was filled. */}
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1 text-xs font-medium">
            {t("machine.providers.auth.nameLabel")}
            <Input
              value={draft.name}
              disabled={busy || readOnly}
                          placeholder={t("machine.providers.auth.namePlaceholder")}
              className="h-8 w-32 text-xs md:text-xs"
              onChange={(event) => setDraft((d) => ({ ...d, name: event.target.value }))}
            />
          </label>
          <label className="grid gap-1 text-xs font-medium">
            {t("machine.providers.auth.baseUrlLabel")}
            <Input
              value={draft.baseUrl}
              disabled={busy || readOnly}
                          placeholder={t("machine.providers.auth.baseUrlPlaceholder")}
              className="h-8 w-44 text-xs md:text-xs"
              onChange={(event) => setDraft((d) => ({ ...d, baseUrl: event.target.value }))}
            />
          </label>
          <label className="grid gap-1 text-xs font-medium">
            {t("machine.providers.auth.tokenLabel")}
            <Input
              // `type="password"`, because the one field on this page that takes a secret is the one
              // field a screenshot, a screen share or a shoulder must not carry.
              type="password"
              value={draft.token}
              disabled={busy || readOnly}
                          placeholder={t("machine.providers.auth.tokenPlaceholder")}
              className="h-8 w-40 text-xs md:text-xs"
              onChange={(event) => setDraft((d) => ({ ...d, token: event.target.value }))}
            />
          </label>
          <label className="grid gap-1 text-xs font-medium">
            {t("machine.providers.auth.modelsLabel")}
            <Input
              value={draft.models}
              disabled={busy || readOnly}
                          placeholder={t("machine.providers.auth.modelsPlaceholder")}
              className="h-8 w-52 text-xs md:text-xs"
              onChange={(event) => setDraft((d) => ({ ...d, models: event.target.value }))}
            />
          </label>
          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={busy || readOnly}
            aria-label={t("machine.providers.auth.addAria", { vendor: label })}
          >
            {t("machine.providers.auth.add")}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">{t("machine.providers.auth.tokenHint")}</p>
        <p className="text-xs text-muted-foreground">{t("machine.providers.auth.modelsHint")}</p>
      </form>

      {/*
        What a stored profile now *does* -- shown only when one is actually selected, which is the
        only state the sentence is true of. It used to be the opposite note ("stored, but not yet in
        use") on a wider condition, because #408 shipped the storage without the injection; the
        daemon now merges the active profile's base URL and token into the vendor child's
        environment (`cadred::adapters::BridgedAdapter::start`), so the disclaimer would be a lie.

        The narrower condition is deliberate. On `cli` or `settings-file` the daemon injects
        nothing, and a note saying credentials are in use beside a mode that does not use them is
        worse than no note at all.
      */}
      {mode === "profile" && profileSupplies ? (
        <p role="note" className="text-xs text-muted-foreground">
          {t("machine.providers.auth.inUse", { vendor: label })}
        </p>
      ) : null}
      {/*
        The same statement for the other mode that now injects something. It used to be true of
        neither and is the point of the change: `settings-file` stored a word and did nothing, so
        selecting it was `cli` under a different label. It is worded to name the *limit* as well as
        the effect, because "CADRE reads your settings file" is exactly the sentence somebody would
        otherwise read as "and therefore obeys the permissions in it".
      */}
      {mode === "settings-file" && READS_A_SETTINGS_FILE(vendor) && fileSupplies ? (
        <p role="note" className="text-xs text-muted-foreground">
          {t("machine.providers.auth.settingsFileInUse", { vendor: label })}
        </p>
      ) : null}
    </section>
  );
}

/**
 * **Does this mode actually put a credential in a session's environment?** — the three predicates
 * the panel and the "In use" notes must agree about.
 *
 * `cadred::providers::ProvidersStore::session_env` returns an **empty map** for a settings file with
 * no `env` block, for a profile with neither a URL nor a token, and for `profile` mode pointing at
 * nothing. In all three the vendor signs in as itself, so anything on this page claiming otherwise
 * is describing auth nobody uses. Shared functions rather than an expression in each place,
 * because the panel and the note being allowed to disagree is how the original defect got in.
 */
function supplies(profile: ProviderProfile | undefined): boolean {
  return profile !== undefined && (Boolean(profile.baseUrl?.trim()) || profile.hasToken);
}

/** The one profile `session_env` looks at, or `undefined` when it would find none. */
function activeProfileOf(provider: MachineProvider | undefined): ProviderProfile | undefined {
  return provider?.profiles.find((profile) => profile.id === provider.activeProfileId);
}

/**
 * The same question of the vendor's own files.
 *
 * **`true` for a daemon that does not report** — an older build, where the mode was shipping and
 * usually working. Silence about a mode that is probably fine is the worse of the two wrong answers
 * when the machine cannot be asked; a *claim* about one the machine has denied is not.
 */
function settingsFileSupplies(provider: MachineProvider | undefined): boolean {
  const file = provider?.settingsFile;
  return file === undefined || file.baseUrl !== undefined || file.hasToken;
}

/** One labelled fact in the block above: a term and the value beside it. */
function AuthFact({ term, value }: { term: string; value: string }) {
  return (
    <div className="flex min-w-0 items-baseline gap-2">
      <dt className={`${EYEBROW} shrink-0`}>{term}</dt>
      <dd className="min-w-0 font-medium [overflow-wrap:anywhere]">{value}</dd>
    </div>
  );
}

/**
 * **What a session started now would actually authenticate with** — the block at the top of the page.
 *
 * # The question it answers, and the one it used to
 *
 * It was headed *"What {{vendor}} is already set up with"* and always rendered the vendor CLI's own
 * configuration — Claude's OAuth account out of `~/.claude.json`. That is a fine answer to *"what
 * does the vendor hold on disk"* and a wrong one to *"what will my sessions use"*, which is how a
 * block sitting directly above the mode picker is read. The two coincide **only** under CLI login,
 * so somebody who switched to Settings file was shown an account their sessions would not touch.
 *
 * So it follows the mode. `cadred::providers::ProvidersStore::session_env` is the authority on what
 * each mode injects, and this is that function's three arms rendered:
 *
 * - **`cli`** — nothing is injected, so the vendor resolves its own login. The reference card, which
 *   is exactly what that login is.
 * - **`settings-file`** — the endpoint and credential CADRE lifts out of the vendor's own files,
 *   reported by the daemon as `settingsFile` and **derived there from the very environment map it
 *   would inject**, so this cannot promise auth a session will not get.
 * - **`profile`** — the selected profile, which is the only one `session_env` looks at.
 *
 * # Two states that are not failures
 *
 * **A mode that supplies nothing falls back to the CLI login**, and that is stated *and then shown*:
 * an empty `env` block, a profile with neither endpoint nor token, `profile` mode pointing at
 * nothing — in every one of them `session_env` returns an empty map and the vendor signs in as
 * itself. Hiding the account there would leave the block blank about the credential that is really
 * in play; showing it without the sentence is the original defect.
 *
 * **A mode this build does not know is not guessed at.** A newer daemon may inject something for it,
 * so the honest render is a refusal to answer — and above all not the OAuth account, which would be
 * the reported defect in its purest form.
 *
 * **Never a credential.** `ProviderProfile` and `ProviderSettingsFile` both carry `hasToken` and no
 * value, so there is nothing here that could render one.
 */
function ActiveAuthCard({
  vendor,
  provider,
  mode,
}: {
  vendor: Vendor;
  provider: MachineProvider | undefined;
  mode: ProviderAuthMode;
}) {
  const t = useT();
  const label = VENDOR_LABELS[vendor];

  if (mode === "settings-file") {
    const file = provider?.settingsFile;
    if (file === undefined) {
      // Two silences again, the pair `ProviderReferenceCard` keeps: gemini has no file to report and
      // a daemon older than the field has one it cannot describe.
      return (
        <p className="text-xs text-muted-foreground">
          {READS_A_SETTINGS_FILE(vendor)
            ? t("machine.providers.auth.activeSettingsFileUnknown", { vendor: label })
            : t("machine.providers.auth.modeSettingsFileNone", { vendor: label })}
        </p>
      );
    }
    if (!settingsFileSupplies(provider)) return <FallsBackToCli vendor={vendor} provider={provider} />;
    return (
      <>
        <dl className="flex flex-col gap-0.5 text-xs">
          <AuthFact
            term={t("machine.providers.auth.keyProviderBaseUrl")}
            value={file.baseUrl ?? t("machine.providers.auth.endpointDefault", { vendor: label })}
          />
          <AuthFact
            term={t("machine.providers.auth.keyCredential")}
            value={t(
              file.hasToken ? "machine.providers.auth.credentialPresent" : "machine.providers.auth.credentialNone",
            )}
          />
        </dl>
        {file.paths.length === 0 ? null : (
          <p className="truncate text-xs text-muted-foreground" title={file.paths.join(", ")}>
            {t("machine.providers.auth.settingsFilePath", {
              paths: file.paths.join(", "),
              count: file.paths.length,
            })}
          </p>
        )}
      </>
    );
  }

  if (mode === "profile") {
    // The *selected* one, because that is the only profile `session_env` reads. A profile carrying
    // neither an endpoint nor a token injects nothing, so it is the fallback case rather than a row
    // of empty values.
    const active = activeProfileOf(provider);
    if (!supplies(active) || active === undefined) return <FallsBackToCli vendor={vendor} provider={provider} />;
    return (
      <dl className="flex flex-col gap-0.5 text-xs">
        <AuthFact term={t("machine.providers.auth.keyProfile")} value={active.name} />
        <AuthFact
          term={t("machine.providers.auth.keyProviderBaseUrl")}
          value={active.baseUrl ?? t("machine.providers.auth.endpointDefault", { vendor: label })}
        />
        <AuthFact
          term={t("machine.providers.auth.keyCredential")}
          value={t(
            active.hasToken ? "machine.providers.auth.credentialPresent" : "machine.providers.auth.credentialNone",
          )}
        />
      </dl>
    );
  }

  if (mode !== "cli") {
    return (
      <p className="text-xs text-muted-foreground">
        {t("machine.providers.auth.activeUnknownMode", { vendor: label })}
      </p>
    );
  }

  return <ProviderReferenceCard vendor={vendor} provider={provider} />;
}

/**
 * **The verdict, and the button that produces one** — the only thing on this page derived from a
 * real turn rather than from a file.
 *
 * # The four states, and why none of them is silence
 *
 * - **absent** — this daemon predates probing. Said plainly, because a Test button over a daemon
 *   that will drop the command is a button that reports a timeout for a missing feature.
 * - **`unprobed`** — nobody has asked. Offered, not accused.
 * - **`pass` / `fail`** — the route that answered, when it was checked, and for a failure the
 *   vendor's **own** error text. Never a sentence composed here: it is the only thing on the page
 *   that tells a person what to fix.
 * - **in flight** — the button says so and is disabled, so a second press cannot start a rival turn.
 *
 * The route is reported beside the verdict because a `pass` is a claim about *one* of `cli`,
 * `settings-file` and `profile`. Switching the mode invalidates it — the daemon's cache key covers
 * the route — and showing which one was tested is what makes that legible instead of surprising.
 */
function ProbeRow({
  vendor,
  provider,
  busy,
  onTest,
}: {
  vendor: Vendor;
  provider: MachineProvider | undefined;
  busy: boolean;
  /** Absent for a reader who may not spend this machine's credential. */
  onTest?: () => void;
}) {
  const t = useT();
  const label = VENDOR_LABELS[vendor];
  const probe = provider?.probe;

  return (
    <div className="flex flex-wrap items-center gap-2 pt-1" data-testid={`provider-probe-${vendor}`}>
      {/* A status region, so the result is heard when the test finishes; a failure is drawn as one. */}
      <span role="status" className={`min-w-0 max-w-full text-xs [overflow-wrap:anywhere] ${probe?.state === "fail" && !busy ? "text-destructive" : "text-muted-foreground"}`}>
        {busy || probe?.state === "probing"
          ? t("machine.providers.auth.testRunning", { vendor: label })
          : probe === undefined
            ? t("machine.providers.auth.testUnsupported")
            : probe.state === "pass"
              ? t("machine.providers.auth.testPass", { route: probe.route, at: probe.checkedAt ?? "" })
              : probe.state === "fail"
                ? t("machine.providers.auth.testFail", { route: probe.route, reason: probe.error ?? "" })
                : t("machine.providers.auth.testUntested")}
      </span>
      {onTest === undefined || probe === undefined ? null : (
        <Button size="sm" variant="ghost" disabled={busy} onClick={onTest}>
          {t("machine.providers.auth.test")}
        </Button>
      )}
    </div>
  );
}

/** The chosen mode injects nothing, so the vendor signs in as itself — said, and then shown. */
function FallsBackToCli({ vendor, provider }: { vendor: Vendor; provider: MachineProvider | undefined }) {
  const t = useT();
  return (
    <>
      <p className="text-xs text-muted-foreground">
        {t("machine.providers.auth.activeSuppliesNothing", { vendor: VENDOR_LABELS[vendor] })}
      </p>
      <ProviderReferenceCard vendor={vendor} provider={provider} />
    </>
  );
}

/** The read-only card: what the vendor's own installation says, and where CADRE read it. */
function ProviderReferenceCard({ vendor, provider }: { vendor: Vendor; provider: MachineProvider | undefined }) {
  const t = useT();
  const label = VENDOR_LABELS[vendor];
  const reference = provider?.reference;
  if (reference === undefined) {
    // Two different silences. A daemon that reads nothing for gemini is not a daemon too old to
    // report -- saying "your daemon does not report this" about gemini would send somebody off to
    // upgrade a daemon that is behaving correctly.
    return (
      <p className="text-xs text-muted-foreground">
        {!READS_A_SETTINGS_FILE(vendor)
          ? t("machine.providers.auth.referenceNone")
          : t("machine.providers.auth.referenceUnknown", { vendor: label })}
      </p>
    );
  }
  if (reference.entries.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        {reference.detail === undefined
          ? t("machine.providers.auth.referenceEmpty", { vendor: label })
          : t("machine.providers.auth.referenceUnreadable", { vendor: label, detail: reference.detail })}
      </p>
    );
  }
  return (
    <>
      <dl className="flex flex-col gap-0.5 text-xs">
        {reference.entries.map((entry) => {
          const key = REFERENCE_KEYS[entry.key];
          // An unrecognised key is shown verbatim rather than dropped: a newer daemon may report
          // one, and hiding it would lose a fact this page exists to show.
          return <AuthFact key={entry.key} term={key === undefined ? entry.key : t(key)} value={entry.value} />;
        })}
      </dl>
      {reference.path === undefined ? null : (
        <p className="truncate text-xs text-muted-foreground" title={reference.path}>
          {t("machine.providers.auth.referencePath", { path: reference.path })}
        </p>
      )}
    </>
  );
}

/**
 * One vendor's models: one row per model, badged with where CADRE learned about it.
 *
 * **One list rather than a group per provenance**, which is what {@link modelRows} makes possible:
 * a model that is both in CADRE's floor and in the vendor's own answer is one row wearing two
 * badges, where two groups would have to put it in one of them and be wrong either way.
 *
 * Its own component because the add field is per-vendor *state*.
 */
function ModelsGroup({
  vendor,
  machineId,
  machineName,
  rows,
  endpoint,
  defaultModel,
  notice,
  onRefresh,
  refreshing,
  busy,
  readOnly,
  onNotice,
  onWrite,
}: {
  vendor: Vendor;
  /** Whose menus a Hide applies to. See `HiddenModels`. */
  machineId: string;
  machineName: string;
  rows: ReturnType<typeof modelRows>;
  /** What the active profile's endpoint listed, or nothing known. See {@link shownModelId}. */
  endpoint: EndpointModels;
  /** The stored machine default, or `""` for none. See the call site. */
  defaultModel: string;
  notice: ReturnType<typeof harvestNotice>;
  /** Harvest this vendor's list again, starting a vendor process. See `machine.models.refresh`. */
  onRefresh: () => void;
  /**
   * This vendor's harvest is running. Its own flag rather than a reading of `busy`, because they
   * disable for different reasons and only one of them should say so on the button: `busy` is a
   * *write* in flight, and a refresh is not a write.
   */
  refreshing: boolean;
  busy: boolean;
  /**
   * Kept separate from `busy` although both disable the same controls, because they are different
   * facts with different lifetimes: `busy` is a latch that clears in a round trip, and this is a
   * standing statement about the machine. Folding them would make a read-only page indistinguishable
   * from one that is permanently mid-write.
   */
  readOnly: boolean;
  onNotice: (message: string | undefined) => void;
  onWrite: (vendor: Vendor, models: readonly CustomModelInput[], defaultModel?: string) => Promise<void>;
}) {
  const t = useT();
  const [draft, setDraft] = useState({ id: "", name: "" });
  const label = VENDOR_LABELS[vendor];
  const entries = modelEntries(vendor, rows, endpoint);
  const presentTags = MODEL_SOURCE_TAGS.filter((tag) => entries.some((entry) => entry.tags.includes(tag)));
  /**
   * The tags switched **off**, rather than the ones switched on, so that "all selected" is the
   * default and stays true of a tag that first appears later — a profile asked for its list, an id
   * added. Kept across a Refresh, because the reader chose it and the list underneath is the same.
   */
  // Persisted per vendor (`hiddenModelSources`), and honoured by the composers' model menus too.
  const hiddenList = useSessionState((s) => s.hiddenModelSources[vendor]);
  const setHiddenModelSources = useSessionState((s) => s.setHiddenModelSources);
  const hiddenTags: ReadonlySet<ModelSourceTag> = useMemo(() => new Set(hiddenList ?? []), [hiddenList]);
  /*
    **Single models hidden from this machine's menus** (#1373), by the key the row is filed under —
    the same identity the menus compare. A view preference kept on this device, like the chips:
    not gated on `readOnly`, because it writes nothing to the machine.
  */
  const hiddenIds = useSessionState((s) => s.hiddenModels[machineId]?.[vendor]);
  const setHiddenModels = useSessionState((s) => s.setHiddenModels);
  const hiddenModelKeys: readonly string[] = hiddenIds ?? [];
  // A row with no tag (an origin this build cannot name) has no chip to hide it by, so it stays.
  const shown = entries.filter((entry) =>
    (entry.tags.length === 0 || entry.tags.some((tag) => !hiddenTags.has(tag)))
    && !hiddenModelKeys.includes(entry.key));
  /*
    Which rows Hide is offered on: a model **only** the endpoint lists. One the CLI also reports
    is the engine's own, and hiding the row would take the CLI's alias out of the menus with it —
    the Show chips are for that; an id a person added has Remove instead; and `default` is never
    hidden, as in the menus.
  */
  const hideable = (entry: ModelEntry) =>
    entry.key !== DEFAULT_MODEL_ID && entry.customIds.length === 0
    && entry.tags.includes("upstream") && !entry.tags.includes("cli");
  /** The vendor an endpoint row names when it is not this engine's own. See `modelFamily`. */
  const crossFamily = (entry: ModelEntry): Vendor | "other" | undefined => {
    if (entry.key === DEFAULT_MODEL_ID || entry.tags.includes("cli")) return undefined;
    const family = modelFamily(entry.key);
    return family === vendor ? undefined : (family ?? "other");
  };
  const tagTitle = (tag: ModelSourceTag): string => {
    if (tag === "upstream") {
      return endpoint.endpoint === undefined
        ? t("machine.providers.models.tagUpstreamTitleBare")
        : t("machine.providers.models.tagUpstreamTitle", { endpoint: endpoint.endpoint });
    }
    return t(TAG_KEYS[tag].title, { vendor: label });
  };
  const customIds = rows.custom.map((row) => row.id);
  /**
   * The custom list as the command wants it — **id and name**, which is what makes every write on
   * this page carry the names rather than flattening them.
   *
   * Reconstructed from the rows rather than held in state, and that is what keeps a *removal* or a
   * *default change* from silently unnaming everything else: those writes send the whole list too,
   * so a list of bare ids would erase every name the machine holds. `ModelRow.label` is the name
   * the daemon read back, and a row whose label is its id had none — which is exactly the round
   * trip `ModelsStore::custom` performs in the other direction.
   */
  const customModels: CustomModelInput[] = rows.custom.map((row) => ({
    id: row.id,
    ...(row.label === row.id ? {} : { name: row.label }),
  }));

  /**
   * The ids the default may be set to, **as advertised strings rather than as display ids**.
   *
   * A row's `id` is the *complete* id this page calls it by (`claude-sonnet-5` for a machine that
   * advertised `sonnet`), and `modelIdentity.ts` is emphatic that the complete id is a display name
   * and the advertised string is what a spawn sends. Storing the display id would pin the machine to
   * a snapshot when the reader chose the pointer — the exact rewrite that module refuses — so the
   * value is `advertisedIds[0]`, which is what the machine actually said.
   *
   * `default` is filtered out because it is CADRE's sentinel rather than a model: it is what the
   * *empty* choice already means, and the daemon stores it as no default anyway.
   *
   * **A row whose stored default is one of its *other* spellings takes that spelling as its value**,
   * and that is not a nicety — it is what stops the control lying. A live claude advertises `sonnet`,
   * `sonnet[1m]` and (under a failed harvest) `claude-sonnet-5` for one model; a default stored as
   * `claude-sonnet-5` is that row, and without this it matched no option and fell through to the
   * "not offered here any more" branch below, which is false and was visible in the first screenshot
   * of this control. Re-spelling the row costs nothing: every string in `advertisedIds` is one the
   * machine said it would take, so the option still sends what the machine advertised.
   */
  const options: { value: string; text: string }[] = [
    ...rows.offered
      .filter((row) => row.advertisedIds[0] !== undefined && row.advertisedIds[0] !== DEFAULT_MODEL_ID)
      .map((row) => {
        const value = (row.advertisedIds.includes(defaultModel) ? defaultModel : row.advertisedIds[0]) as string;
        // The row's best name — the one the list above shows — *and* the string that will be sent,
        // because on this page they are routinely different: `Sonnet 5` is the row `sonnet` is
        // displayed under. A custom id is its own label, so repeating it would read as "mine — mine".
        const name = entries.find((entry) => entry.key === row.id)?.label ?? row.label;
        return { value, text: name === value ? value : t("machine.providers.models.defaultOption", { label: name, id: value }) };
      }),
    // A custom id by the same best name as its row, when it has one other than itself.
    ...customIds.map((id) => {
      const name = entries.find((entry) => entry.customIds.includes(id))?.label ?? id;
      return { value: id, text: name === id ? id : t("machine.providers.models.defaultOption", { label: name, id }) };
    }),
  ];
  /*
    **A stored value the list does not offer is added rather than dropped.**

    Reachable and not rare: the vendor retires an id, a custom id is removed, the harvest starts
    succeeding and supersedes the floor row somebody picked from. A `select` whose value matches no
    option silently shows the first one, which would tell the reader their machine is set to
    something it is not — and the next write would then make that lie true.
  */
  if (defaultModel !== "" && !options.some((option) => option.value === defaultModel)) {
    options.push({ value: defaultModel, text: t("machine.providers.models.defaultUnknown", { id: defaultModel }) });
  }

  const submit = () => {
    const id = draft.id.trim();
    const name = draft.name.trim();
    if (id === "") return;
    /*
      A duplicate is not an error and is not sent. Checked against every **advertised string**, and
      pointedly *not* against a row's display id.

      The strings are what the daemon compares: an id the vendor already reported is one it would
      drop from the custom list anyway (`crates/cadred/src/models.rs`), so adding it would look like
      a change that silently did nothing. A display id is a different thing — `claude-sonnet-5` is
      what this page *calls* the row the vendor advertised as `sonnet`, and refusing it would refuse
      exactly the pin somebody wants: an alias is a pointer that can be repointed, and writing the
      complete id into `config.json` is how you stop it moving. (Raised by an independent review,
      which was right that the first version refused it.)
    */
    const known = [...rows.offered.flatMap((row) => row.advertisedIds), ...rows.custom.map((row) => row.id)];
    if (known.includes(id)) {
      onNotice(t("machine.providers.models.duplicate", { id, vendor: label }));
      return;
    }
    onNotice(undefined);
    setDraft({ id: "", name: "" });
    // No `defaultModel`: absent means *keep*, so adding an id cannot disturb the default. That
    // asymmetry is the whole reason the command's field is three-valued.
    //
    // The name is spread rather than sent as `""`, because absent and empty are the same statement
    // here and the wire spells that absence — see `CustomModelInput`.
    void onWrite(vendor, [...customModels, { id, ...(name === "" ? {} : { name }) }]);
  };

  return (
    <section className="flex flex-col gap-1">
      {/* The heading and the refresh share a row: the control acts on this list, and a button under
          the three explanatory lines below would read as acting on the *editor* at the bottom. */}
      <div className="flex items-center justify-between gap-2">
        <h4 className={SECTION_LABEL}>
          {t("machine.providers.models.heading")}
        </h4>
        {/*
          Not gated on `readOnly`. Every other control here writes to the machine's config and so
          needs the share role; this one only asks the machine to re-read what its own vendor
          reports, which changes nothing a viewer could not already see. Gating it would leave a
          read-only viewer looking at a stale list with no way to ask for a current one.

          `busy` still disables it, because a write in flight is computed from the list on screen and
          a refresh replaces that list underneath it.
        */}
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={refreshing || busy}
          onClick={onRefresh}
          title={t("machine.providers.models.refreshWhy", { vendor: label })}
          // Hoverable while disabled: the title is what says why Refresh cannot run.
          className="shrink-0 text-muted-foreground disabled:pointer-events-auto disabled:cursor-not-allowed"
        >
          {t(refreshing ? "machine.providers.models.refreshing" : "machine.providers.models.refresh")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {t("machine.providers.models.lead", { machine: machineName, vendor: label })}
      </p>
      {/* Never a validity claim. `set_model` answers success for an id that does not exist, so the
          turn is where a wrong pick surfaces -- and an id is accepted or refused per *endpoint*. */}
      <p className="text-xs text-muted-foreground">{t("machine.providers.models.notValidated")}</p>

      {notice === undefined ? null : (
        <p role="status" className="text-xs text-muted-foreground">
          {t(notice.key, { vendor: label, ...(notice.outcome === undefined ? {} : { outcome: notice.outcome }) })}
          {notice.detail === undefined
            ? null
            : ` ${t("machine.providers.models.harvestDetail", { detail: notice.detail })}`}
        </p>
      )}

      {/*
        **One list, every source, a tag per source** — and a filter over the tags. A model one
        source reports and another lists is one row wearing both tags, not two rows: `claude-opus-5`
        reported by the CLI and listed by the endpoint is still one model.

        The filter offers only the tags some row carries, so it never holds a chip that would
        filter to nothing. All are on by default; a row shows when *any* of its tags is on.
      */}
      {presentTags.length === 0 ? (
        <p className="mt-1 text-xs text-muted-foreground">{t("machine.providers.models.listEmpty", { vendor: label })}</p>
      ) : (
        <>
          <div
            role="group"
            aria-label={t("machine.providers.models.sourceFilterAria")}
            className="mt-1 flex flex-wrap items-center gap-1"
          >
            <span className={EYEBROW}>{t("machine.providers.models.sourceFilterLabel")}</span>
            {presentTags.map((tag) => {
              const on = !hiddenTags.has(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  aria-pressed={on}
                  onClick={() => {
                    const next = new Set(hiddenTags);
                    if (on) next.add(tag);
                    else next.delete(tag);
                    setHiddenModelSources(vendor, MODEL_SOURCE_TAGS.filter((each) => next.has(each)));
                  }}
                  className={cn(
                    "rounded-full border px-2 py-0.5 text-2xs",
                    on
                      ? "border-primary-ink/40 bg-primary/10 text-foreground"
                      : "border-border text-muted-foreground line-through",
                    FOCUS_RING,
                  )}
                >
                  {t(TAG_KEYS[tag].label)}
                </button>
              );
            })}
          </div>
          {shown.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("machine.providers.models.filterEmpty")}</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {shown.map((entry) => (
                <li key={entry.key} className="flex items-center gap-2 rounded-md bg-accent px-2 py-1">
                  <span className="min-w-0 flex-1">
                    {/* The id beside the label — the complete one where something *corroborates* it,
                        and otherwise the string a spawn sends. See `shownModelId`. A row whose best
                        name is its id says it once rather than twice. */}
                    {/* Wraps rather than truncates: the suffix of an id is often what tells two apart. */}
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                      <span className="min-w-0 break-all font-medium">{entry.label}</span>
                      {entry.label === entry.shownId ? null : (
                        <span className="break-all font-mono text-xs text-muted-foreground">{entry.shownId}</span>
                      )}
                    </span>
                    {entry.description ? (
                      <span className="block break-words text-xs text-muted-foreground">{entry.description}</span>
                    ) : null}
                  </span>
                  <span className="flex shrink-0 flex-wrap items-center justify-end gap-1 text-2xs text-muted-foreground">
                    {entry.longContext ? (
                      <span title={t("machine.providers.models.longContextTitle", { vendor: label })}>
                        {t("machine.providers.models.longContextBadge")}
                      </span>
                    ) : null}
                    {(() => {
                      // Another vendor's id, served by an aggregating proxy (#1373): said, not hidden.
                      const family = crossFamily(entry);
                      return family === undefined ? null : (
                        <span
                          data-model-family={family}
                          title={t("machine.providers.models.familyBadgeTitle", { vendor: label })}
                          className="rounded-full border border-primary-ink/40 px-1.5 py-px text-primary-ink"
                        >
                          {t(FAMILY_BADGE_KEYS[family])}
                        </span>
                      );
                    })()}
                    {entry.tags.map((tag) => (
                      <span
                        key={tag}
                        data-model-tag={tag}
                        title={tagTitle(tag)}
                        className="rounded-full border border-border px-1.5 py-px"
                      >
                        {t(TAG_KEYS[tag].label)}
                      </span>
                    ))}
                  </span>
                  {hideable(entry) ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      title={t("machine.providers.models.hideTitle", { vendor: label })}
                      aria-label={t("machine.providers.models.hideAria", { id: entry.key, vendor: label })}
                      onClick={() => setHiddenModels(machineId, vendor, [...hiddenModelKeys, entry.key])}
                    >
                      {t("machine.providers.models.hide")}
                    </Button>
                  ) : null}
                  {entry.customIds.length === 0 ? null : (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy || readOnly}
                      aria-label={t("machine.providers.models.removeAria", { id: entry.customIds[0], vendor: label })}
                      onClick={() =>
                        // The whole list minus this row's own ids, **names and all**: a removal that
                        // sent bare ids would strip every other row's name on its way past.
                        void onWrite(vendor, customModels.filter((other) => !entry.customIds.includes(other.id)))
                      }
                    >
                      {t("machine.providers.models.remove")}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {/*
        **What was hidden, and the way back** (#1373). Every hidden id is listed, including one the
        endpoint no longer serves, so nothing a person hid is ever out of reach of Restore.
      */}
      {hiddenModelKeys.length === 0 ? null : (
        <div className="mt-1 flex flex-col gap-1" data-testid={`hidden-models-${vendor}`}>
          <h5 className={EYEBROW}>{t("machine.providers.models.hiddenHeading", { count: hiddenModelKeys.length })}</h5>
          <p className="text-xs text-muted-foreground">{t("machine.providers.models.hiddenLead", { vendor: label })}</p>
          <ul className="flex flex-col gap-1">
            {hiddenModelKeys.map((key) => {
              const name = entries.find((entry) => entry.key === key)?.label ?? key;
              return (
                <li key={key} className="flex items-center gap-2 rounded-md border border-dashed border-border px-2 py-1 text-muted-foreground">
                  <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                    <span className="min-w-0 break-all">{name}</span>
                    {name === key ? null : <span className="break-all font-mono text-xs">{key}</span>}
                  </span>
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-label={t("machine.providers.models.restoreAria", { id: key, vendor: label })}
                    onClick={() => setHiddenModels(machineId, vendor, hiddenModelKeys.filter((other) => other !== key))}
                  >
                    {t("machine.providers.models.restore")}
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/*
        **Which model this machine starts when a spawn names none.**

        The app's own `Select`, like every other picker on this surface. It was a native `<select>`
        on the argument that a popover menu inside a scrolling dialog is a layering problem — which
        it is not: Radix portals the menu to `document.body` *after* the dialog's own portal, so it
        stacks above at the same `z-50`, and `AddProjectDialog` and `ForkSessionDialog` have both
        been doing exactly this. What the native widget really bought was the platform's own
        rendering, which is the thing that made it stand out as ugly beside the rest of the page.

        Placed between the offered list and the custom one because it is a statement *about* the list
        above it, and because it must be readable without scrolling past the ids it names.
      */}
      <div className="mt-2 flex flex-col gap-1 rounded bg-accent px-2 py-1.5">
        <label className="flex flex-wrap items-center gap-2 text-xs" htmlFor={`default-model-${vendor}`}>
          <span className="font-medium">{t("machine.providers.models.defaultHeading")}</span>
          {/*
            `itemForValue` / `valueForItem` rather than a sentinel string: a custom id is whatever
            somebody typed into the box below, so any spelling this file reserved for "no default"
            is a spelling a model could have. See `ui/select.tsx`.
          */}
          <Select
            value={defaultModel === "" ? NOTHING_ITEM : itemForValue(defaultModel)}
            disabled={busy || readOnly}
            onValueChange={(next) => {
              onNotice(undefined);
              /*
                **The whole custom list goes with it**, because `machine.models.write` replaces that
                list on every call — sending the default alone with an empty `ids` would delete every
                custom id on the machine. The default itself is `""` for the first row, which is the
                command's *clear*, and never `undefined`, which would be *keep* and make this control
                do nothing.
              */
              void onWrite(vendor, customModels, valueForItem(next));
            }}
          >
            <SelectTrigger
              id={`default-model-${vendor}`}
              size="xs"
              /* `bg-background` rather than the trigger's own `bg-accent`, and `flex-1` rather than
                 the inline size's `w-auto`: this control sits *inside* an `bg-accent` strip and has
                 to be a step off it, and it holds a model id, which is as long as it is. Both were
                 true of the `<select>` this replaced, for the same two reasons. */
              className="min-w-0 flex-1 bg-background"
              aria-label={t("machine.providers.models.defaultAria", { vendor: label })}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NOTHING_ITEM}>
                {t("machine.providers.models.defaultNone", { vendor: label })}
              </SelectItem>
              {options.map((option) => (
                <SelectItem key={option.value} value={itemForValue(option.value)}>
                  {option.text}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        {/*
          What the setting *does*, and pointedly not a promise that it works — the id is not
          validated here, on the machine, or anywhere else. Two sentences because the second is the
          non-obvious half: this is the machine's own answer, so it applies to a session somebody
          else starts on it and to `cadre run` in a terminal, not only to this app's composer.
        */}
        <p className="text-xs text-muted-foreground">
          {defaultModel === ""
            ? t("machine.providers.models.defaultHintNone", { machine: machineName, vendor: label })
            : t("machine.providers.models.defaultHint", { machine: machineName, vendor: label })}
        </p>
      </div>

      <p className="mt-1 text-xs text-muted-foreground">{t("machine.providers.models.customLead")}</p>

      <form
        className="mt-1 flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {/*
          **The name first, then the id**, in the order the row reads. It is the narrower of the two
          because a model id is as long as it is and the field that must not wrap is that one.
        */}
        <Input
          value={draft.name}
          disabled={busy || readOnly}
          aria-label={t("machine.providers.models.addNameAria", { vendor: label })}
          placeholder={t("machine.providers.models.addNamePlaceholder")}
          className="h-8 w-32 text-xs md:text-xs"
          onChange={(event) => setDraft((d) => ({ ...d, name: event.target.value }))}
        />
        <Input
          value={draft.id}
          disabled={busy || readOnly}
          aria-label={t("machine.providers.models.addAria", { vendor: label })}
          placeholder={t("machine.providers.models.addPlaceholder")}
          className="h-8 flex-1 text-xs md:text-xs"
          onChange={(event) => setDraft((d) => ({ ...d, id: event.target.value }))}
        />
        {/*
          An `aria-label`, because the visible word is "Add" on more than one form on this page: a
          screen reader's button list would otherwise hold two controls with one name and no way to
          tell which of them belongs to the model field.

          **Gated on the id alone**, because the name is optional: an id is a perfectly good thing
          to call a model, and requiring a name would make this form refuse a paste.
        */}
        <Button
          type="submit"
          variant="outline"
          size="sm"
          disabled={busy || readOnly || draft.id.trim() === ""}
          aria-label={t("machine.providers.models.addSubmitAria", { vendor: label })}
        >
          {t("machine.providers.models.add")}
        </Button>
      </form>
    </section>
  );
}
