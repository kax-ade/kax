import { useMemo, useState } from "react";
import { Cpu, FolderOpen, GitBranch } from "lucide-react";
import { useSessionState } from "../../react/context.js";
import { ProviderLabel } from "../ProviderIcon.js";
import { PROVIDERS, type Vendor, type WorktreeInfo } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { COMPOSER_PILL, COMPOSER_PILL_ICON } from "../composer-chrome.js";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "../ui/select.js";
import { modelOptionFor, shownModelOptions, withoutHiddenModels, type ModelOption } from "../useAvailableModels.js";
import { ModelMenuGroups } from "../ModelMenuGroups.js";
import { type MachineAdvertisement } from "../SpawnModeChoice.js";
import { vendorSelectable } from "./vendorSelectable.js";
import type { SpawnPathOption } from "../session-list.js";
import type { DraftChat } from "../../store/drafts.js";
import { PermissionModePicker } from "../PermissionModePicker.js";
import { longContextKeys, ModelRowAside } from "../ModelRowAside.js";
import { useEndpointModels, useProbedProviders } from "../useEndpointModels.js";
import { MachineAccessMark } from "../MachineSharingToggle.js";
import { ThisMachineBadge, useThisMachineId } from "../ThisMachineBadge.js";
import {
  DRAFT_VENDORS,
  decodeFolderValue,
  encodeFolderValue,
  folderHasIsolation,
  worktreeRunIn,
  type MachineFolderGroup,
} from "./draftSpawn.js";

/**
 * The sentinel value of the `Add folder…` entry.
 *
 * A value rather than a separate control, because the choice a reader is making is "which folder" and
 * "one that is not listed yet" is one of the answers. `:` keeps it out of the space of absolute paths
 * on every platform CADRE runs on, so it can never collide with a real option -- and it carries no
 * `␟`, so `decodeFolderValue` reads it as "not a folder" rather than as a machine called `draft`.
 */
export const ADD_FOLDER_VALUE = "draft:add-folder";

/**
 * The sentinel value of the provider menu's `Configure providers…` entry.
 *
 * Spelled like {@link ADD_FOLDER_VALUE} and safe for the same reason: `:` keeps it out of the space
 * of `Vendor` wire values, which are bare lower-case words, so it can never collide with a real one.
 */
export const CONFIGURE_PROVIDERS_VALUE = "draft:configure-providers";

/**
 * The controls a chat needs before it can exist, on the footer row of the composer card.
 *
 * **Inside the card, under the field** (design 2026-08-21 §2 D4 as amended 2026-08-21 -- the original
 * D4 docked this strip *above* an input pinned to the bottom of the pane, "layout B"). The new-chat
 * surface centres the composer, and a card whose field and controls are one bordered block is what
 * makes the whole thing read as a single place to start rather than as an empty transcript with a
 * toolbar over it. The controls still sit under the text for the reason layout B put them above it:
 * four triggers beside a growing textarea is a row that reflows while somebody types into it.
 *
 * **Everything unset is neutral** (D7). No warning colour, no red ring, no asterisk: a chat nobody
 * has configured yet is a new chat, not an error, and the one thing that reports incompleteness is
 * the disabled Send and the single line of text below it -- exactly as `composerReason` does for a
 * session that cannot be typed into. The leading icons are what make an unset control read as its
 * subject rather than as an empty box, which is the job a placeholder alone was doing badly.
 *
 * **There is no interface (chat/terminal) control** (D10). `TERMINAL_CAPABLE_VENDORS` is empty under
 * the Preview pty gate, so the choice `SpawnFlow` offered has one selectable value; it returns with
 * the gate rather than living here as a radio pair that cannot move.
 *
 * **There is no machine control either**, and that is the other half of this change: the machine is a
 * *heading* inside the folder menu. Choosing "which machine" before "which folder" was asking the
 * reader to answer a question they only ever answered by way of the folder anyway.
 */
export function DraftControls({
  draft,
  groups,
  folder,
  worktrees,
  models,
  model,
  runIn,
  machine,
  disabled = false,
  attach,
  onPatch,
  onPickFolder,
  onAddFolder,
  onConfigureProviders,
}: {
  draft: DraftChat;
  /**
   * The folders the menu offers: the draft's own machine, and nothing else.
   *
   * Still a list of groups, and still drawn with its machine's name, offline marker and access icon
   * over it, because on a shared machine none of those three are things the reader already knows. It
   * is a list of one because a chat now starts on the machine it was started under; see
   * `MachineFolderGroup`.
   */
  groups: readonly MachineFolderGroup[];
  /**
   * The **resolved** folder, model and run-in, and the reason all three are props rather than derived
   * here.
   *
   * A draft is durable and everything it names can go away underneath it. Resolving in two places is
   * how the controls and Send came to disagree - the control drew its placeholder because Radix matched
   * no item, while Send stayed live and passed the dead value on - so `DraftPanel` resolves once and
   * both halves read the same answer. See its own comment.
   */
  folder: SpawnPathOption | undefined;
  /** The chosen folder's worktrees, if it has a daemon project that can hold any. */
  worktrees: readonly WorktreeInfo[];
  models: readonly ModelOption[];
  model: string | undefined;
  runIn: string;
  machine: MachineAdvertisement | undefined;
  /** True while a send is in flight: the spawn carries the render it was pressed in. */
  disabled?: boolean;
  /** The paperclip, rendered by the panel because it owns the staged files. Placed first in the row. */
  attach?: React.ReactNode;
  onPatch: (patch: Partial<DraftChat>) => void;
  /**
   * A folder was chosen, on `machineId` - which `groups` now makes the draft's own machine.
   *
   * The machine still travels with the path rather than being assumed, because the value Radix hands
   * back is a `machineId␟path` pair and dropping half of it here would only move the decoding
   * somewhere with less to check it against. What a folder *means* stays the panel's business; a
   * control that draws a menu should not be the thing that knows.
   */
  onPickFolder: (machineId: string, path: string) => void;
  /** Opens the route that registers a folder. See `DraftPanel` for where that goes and why. */
  onAddFolder: () => void;
  /**
   * Opens this machine's Providers page — the way out of a provider the probe has refused.
   *
   * Optional, so a caller with nowhere to send the reader simply gets no such row rather than a
   * button that does nothing. Owned by the panel for the same reason `onAddFolder` is: where a route
   * goes is not a thing a control that draws a menu should know.
   */
  onConfigureProviders?: () => void;
}) {
  const t = useT();
  const thisMachineId = useThisMachineId();
  const project = folder?.project;
  const showWorktree = folderHasIsolation(folder);
  // The row the stored id belongs to — itself, or the row whose 1M variant it is.
  const selectedModel = modelOptionFor(models, model);
  const atLongContext = model !== undefined && selectedModel?.longContextId === model;
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  /** Pick `row` with or without 1M and close the menu. */
  const pickRow = (row: ModelOption, on: boolean) => {
    setModelMenuOpen(false);
    onPatch({ model: on ? (row.longContextId ?? row.id) : row.id });
  };
  /*
    Hidden entirely for a vendor with no 1M model anywhere in its list, rather than drawn dead.

    Not a contradiction of this file's "disabled rather than absent" rule for the provider: that rule
    is about a control whose subject exists and is currently out of reach. Codex has never served a
    `[1m]` id at all, so the switch there would name a concept that does not exist for it - and this
    row already reflows onto a second line at four controls.
  */
  /*
    What the endpoint this draft's machine authenticates through says it serves (#453, #454).

    Asked once for the whole menu rather than per row, and gated on the same condition the trigger
    is: a card with no models listed, or one whose controls are dead mid-send, has nothing to
    describe. See `ComposerModelPicker` for the same call and `useEndpointModels` for the one
    condition under which it answers at all.
  */
  const endpoint = useEndpointModels(draft.machineId, draft.vendor, !disabled && models.length > 0);
  // The Models list's "Show" filter, honoured here. The chosen model always stays listed.
  const hiddenSources = useSessionState((s) => (draft.vendor === undefined ? undefined : s.hiddenModelSources[draft.vendor]));
  // And the single models hidden there for this machine (#1373).
  const hiddenModels = useSessionState((s) => (draft.vendor === undefined ? undefined : s.hiddenModels[draft.machineId]?.[draft.vendor]));
  const menu = useMemo(
    () => withoutHiddenModels(
      shownModelOptions(models, hiddenSources, selectedModel?.id, endpoint.served, draft.vendor),
      hiddenModels,
      selectedModel?.id,
      draft.vendor,
    ),
    [models, hiddenSources, hiddenModels, selectedModel?.id, endpoint.served, draft.vendor],
  );
  /*
    **The verdicts, and the ask that produces them** (provider-probe spec §6.2).

    `useProbedProviders` rather than `useMachineProviders`, because this is the surface whose gate
    refuses an unverified vendor: a menu that only read would disable every vendor on a machine
    nobody had probed, with nothing here able to change it. Asking is what turns `unprobed` into a
    state that clears in seconds. It shares the cache and the round trip with `endpoint` above, so
    the two lines under a row and the row's own enabled state are one reading of one machine.

    Not gated on `disabled`, unlike `endpoint`: a card mid-send still draws its provider menu, and a
    verdict that arrived only for an idle card would make the enabled set change under the reader
    the moment a send settled.
  */
  const providers = useProbedProviders(draft.machineId, draft.machineId !== "")?.providers;
  /*
    The value the trigger reads back, and it names the *draft's* machine rather than the group the
    option was picked from. A path only ever belongs to the machine whose draft holds it: choosing one
    elsewhere moves the draft, so by the time this renders again the two agree.
  */
  const folderValue = folder === undefined ? "" : encodeFolderValue(draft.machineId, folder.path);

  return (
    <div
      // `flex-wrap`: a narrow pane puts the worktree control on a second line rather than squeezing
      // four triggers until the paths in them are unreadable.
      className="flex flex-wrap items-center gap-1"
      role="group"
      aria-label={t("spawn.draft.controlsAria")}
    >
      {attach}

      <Select
        // `dropUp` on all four: this row is the bottom edge of the card, which is itself at the
        // bottom of the pane, so there is never room below a trigger here. See `ui/select.tsx` --
        // the flag is what turns the pill's chevron the same way the list actually goes.
        dropUp
        value={folderValue}
        disabled={disabled}
        onValueChange={(next) => {
          if (next === ADD_FOLDER_VALUE) {
            onAddFolder();
            return;
          }
          const picked = decodeFolderValue(next);
          // Defensive rather than asserting: every entry in this menu flows through one handler, and
          // a control that threw on a value it did not mint would take the pane down with it.
          if (picked !== undefined) onPickFolder(picked.machineId, picked.path);
        }}
      >
        <SelectTrigger aria-label={t("spawn.draft.folderAria")} className={TRIGGER}>
          <FolderOpen className={COMPOSER_PILL_ICON} aria-hidden />
          <SelectValue placeholder={t("spawn.draft.folderPlaceholder")} />
        </SelectTrigger>
        <SelectContent>
          {groups.map((group) => (
            <SelectGroup key={group.machineId}>
              {/*
                The machine, as a heading. Its name is a proper noun and is never translated; only
                the offline marker around it is, which is why that is a whole key rather than a word
                glued to the end of the name.
              */}
              <SelectLabel className="text-xs normal-case tracking-normal">
                <span className="flex items-center gap-1.5">
                  <span className="min-w-0 truncate">
                    {group.online ? group.name : t("spawn.draft.machineOffline", { machine: group.name })}
                  </span>
                  {/*
                    The one list where this badge earns the most: these headings are the reader deciding
                    *where to run something*, and a folder under the wrong heading moves the whole draft
                    to another box.
                  */}
                  {group.machineId === thisMachineId ? <ThisMachineBadge /> : null}
                </span>
                {/*
                  And the one list where the access icon earns the most, for the same reason: picking a
                  folder here is picking the box the work runs on, so "you can only watch this one" is
                  worth knowing *before* the draft is sent rather than after it is refused.
                */}
                <MachineAccessMark machineId={group.machineId} interactive={false} />
              </SelectLabel>
              {group.folders.map((option) => (
                <SelectItem
                  key={option.path}
                  value={encodeFolderValue(group.machineId, option.path)}
                  /*
                    Listed but not selectable while the machine is down, rather than dropped. A folder
                    that vanishes from the menu is indistinguishable from one that was never
                    registered, and the machine being offline is a fact worth showing - it is the
                    reason, and it is temporary.
                  */
                  disabled={!group.online}
                  className="font-mono text-xs"
                >
                  {option.path}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
          {/*
            One `Add folder…`, and it registers on the draft's *own* machine. Per-group entries would
            offer to add a folder to a box the reader is not looking at, through a settings dialog
            that would then be for a different machine than the one they were browsing.
          */}
          <SelectItem value={ADD_FOLDER_VALUE}>{t("spawn.draft.addFolder")}</SelectItem>
        </SelectContent>
      </Select>

      <Select
        dropUp
        value={draft.vendor ?? ""}
        disabled={disabled}
        /*
          **The model goes with the provider.** `claude-opus-4-6` is not something codex can be asked
          for, so keeping the previous vendor's id would leave a model chosen that the new provider
          does not offer - which `resolveModel` would then read as unset anyway. Clearing it says so at
          the moment of the switch, where the reader can see the model control go blank and pick again,
          rather than one control silently invalidating another.
        */
        onValueChange={(next) => {
          // The sentinel is a route, not a vendor — the same shape `ADD_FOLDER_VALUE` uses in the
          // folder menu above, and for the same reason: "go somewhere that can fix this" is one of
          // the answers to "which provider", so it belongs in the list rather than beside it.
          if (next === CONFIGURE_PROVIDERS_VALUE) {
            onConfigureProviders?.();
            return;
          }
          onPatch({ vendor: next as Vendor, model: undefined });
        }}
      >
        <SelectTrigger aria-label={t("spawn.draft.providerAria")} className={TRIGGER}>
          <SelectValue placeholder={t("spawn.draft.providerPlaceholder")} />
        </SelectTrigger>
        <SelectContent>
          {/*
            Both vendors, always, with the one this machine cannot run **disabled rather than
            absent** - `SpawnFlow` made the argument and it is unchanged: a control that is simply
            missing for a reason nobody states is indistinguishable from one that is broken, and
            `capabilities` is legitimately empty on a healthy machine until `daemon.info.result`
            lands. The ids are the wire enum and are proper nouns, so they are not translated.

            **And disabled for a second reason now**: a vendor whose probe failed cannot complete a
            turn, so offering it here would be offering a chat that ends in the vendor's own error at
            the first prompt. `vendorSelectable` composes the two questions and states which of them
            refused; the `description` under the row is where the answer goes, because a disabled
            `SelectItem` has no tooltip a keyboard reader would ever reach.
          */}
          {DRAFT_VENDORS.map((vendor) => {
            const verdict = vendorSelectable(machine, providers, vendor);
            return (
              <SelectItem
                key={vendor}
                value={vendor}
                disabled={!verdict.selectable}
                // The reason stays readable: the item fades its label, not the explanation of why.
                className="data-[disabled]:opacity-100 [&[data-disabled]>span:last-child>span:first-child]:opacity-50"
                // `aside={null}` is what makes `SelectItem` announce the description as the option's
                // `aria-describedby`; without it a screen reader heard a disabled "claude" and none of
                // why. Only on a refused row, so a usable one keeps its single-line layout. Raised by
                // an independent review.
                {...(verdict.reason === undefined ? {} : { aside: null })}
                description={
                  verdict.reason === undefined ? undefined : verdict.reason === "testing" ? (
                    <span className="text-xs text-muted-foreground">{t("spawn.draft.vendorTesting")}</span>
                  ) : (
                    /*
                      **Named as unavailable, then why** (#1366). A row that only faded, with the
                      daemon's sentence under it, read as "this build has no Claude" to people who
                      met it on an installer missing its Claude host: nothing on the row said the
                      vendor was *refused here*, and the sentence was easy to take for a hint. The
                      headline says what it is; the sentence below it is the daemon's own, which
                      names the fix.
                    */
                    <span className="flex flex-col text-xs">
                      <span className="font-medium text-warn">
                        {t("spawn.draft.vendorUnavailable", { vendor: PROVIDERS[vendor].label })}
                      </span>
                      <span className="text-muted-foreground">{verdict.detail ?? t("spawn.draft.vendorUnusable")}</span>
                    </span>
                  )
                }
              >
                <ProviderLabel machineId={draft.machineId} vendor={vendor} label={vendor} />
              </SelectItem>
            );
          })}
          {/*
            **The way out, in the menu that refused.** A reader told Codex cannot be chosen has no
            route from here to the page that would let them fix it — the machine settings are three
            clicks away behind a name in the chat list — so the refusal would be a dead end wearing a
            reason. Rendered only when something actually failed: a menu whose vendors all work has
            nothing to configure from here, and a permanent extra row would make the common case
            noisier to serve the rare one.
          */}
          {DRAFT_VENDORS.some((vendor) => {
            // `cannot-launch` too (#1366): its fix is on the Providers page as well — install or
            // point at the CLI, or read why the machine refuses it — so a refusal without this row
            // was a dead end.
            const reason = vendorSelectable(machine, providers, vendor).reason;
            return reason === "failed" || reason === "cannot-launch";
          }) ? (
            <SelectItem value={CONFIGURE_PROVIDERS_VALUE}>
              {t("spawn.draft.configureProviders")}
            </SelectItem>
          ) : null}
        </SelectContent>
      </Select>

      <Select
        dropUp
        // The resolved id, so a model this provider does not offer reads as *unset* rather than as a
        // trigger showing a placeholder over a value Send would have passed on. See the props.
        value={selectedModel?.id ?? ""}
        open={modelMenuOpen}
        onOpenChange={setModelMenuOpen}
        onValueChange={(next) => onPatch({ model: next })}
        // `models.length === 0` is not "no models exist": a provider that has not been chosen has
        // nothing to list, and a dead trigger says that better than an empty menu the reader has to
        // open to find out.
        disabled={disabled || models.length === 0}
      >
        <SelectTrigger aria-label={t("spawn.draft.modelAria")} className={TRIGGER}>
          <Cpu className={COMPOSER_PILL_ICON} aria-hidden />
          {selectedModel === undefined
            ? <SelectValue placeholder={t("spawn.draft.modelPlaceholder")} />
            : <span className="truncate">{atLongContext ? t("session.transcript.longContextPill", { model: selectedModel.label }) : selectedModel.label}</span>}
        </SelectTrigger>
        <SelectContent className="min-w-[max(22rem,var(--anchor-width))]">
          {/* In a section per vendor when a proxy serves several (#1373). See `ModelMenuGroups`. */}
          <ModelMenuGroups options={menu} vendor={draft.vendor}>{(model) => (
            <SelectItem
              key={model.id}
              value={model.id}
              /*
                **What the row actually resolves to, in the machine's own words.**

                The `default` row is why this is here at all: it is the one entry whose label says
                nothing about which model runs, and the machine answers that question itself. On a
                live claude the vendor's own sentence is "Use the default model (currently Opus 4.8
                (1M context))"; on a machine that has configured a default of its own the daemon
                replaces it with what it will really start (`cadred::models::describe_default`). So
                this line is true in both, and it is never composed here out of two half-facts — the
                client has no business guessing what another box resolves `default` to.

                Where a vendor offers none — under a failed harvest the built-in floor's weaker
                "Let the agent use whatever model it is configured for", and for every custom id
                nothing at all — the row degrades to a label alone rather than to an invented
                resolution. Nothing here is a claim that the id works: no id is validated anywhere.

                Rendered for **every** row that has one rather than only for `default`, because the
                field is the vendor's description of the model and there is no reason a reader
                should see it for one row and not the next.

                Untranslated, like the label above it: this is reported by the machine, not chrome.

                `line-clamp-1` with a `title`: a row is at most two lines — the name with its id on
                the right, then this — so a long vendor sentence is cut and the rest is a hover away.
              */
              /*
                **The id beside the name, lighter.** The id is the fact and the sentence is prose: on
                a proxied endpoint the vendor's own description was measured *wrong* (it called
                `opus[1m]` "Opus 4.8 with 1M context" against an endpoint serving no 4.8), so the id
                sits on the first line where a reader meets it first. `default` is the exception and
                `ModelIdLine` renders nothing for it, which leaves that row exactly as #449 left
                it — the machine's own resolution text, alone.
              */
              className="py-1.5 text-xs"
              aside={draft.vendor === undefined ? null : (
                <ModelRowAside
                  vendor={draft.vendor}
                  option={model}
                  endpoint={endpoint}
                  on={atLongContext && model.id === selectedModel?.id}
                  onLongContext={(on) => pickRow(model, on)}
                />
              )}
              onKeyDown={longContextKeys(model, (on) => pickRow(model, on))}
              // Selecting the row that is already chosen raises no change, so a click on it is read
              // here: picking the model's row means the model without 1M.
              onClick={() => { if (atLongContext && model.id === selectedModel?.id && !model.longContextOnly) pickRow(model, false); }}
              description={
                model.description === undefined ? undefined : (
                  <span className="line-clamp-1 text-2xs text-muted-foreground group-data-[highlighted]:text-accent-foreground/80" title={model.description}>
                    {model.description}
                  </span>
                )
              }
            >
              {model.label}
            </SelectItem>
          )}</ModelMenuGroups>
        </SelectContent>
      </Select>



      {/*
        **What this session will ask about**, after everything about what it will run.

        Not between the model and its 1M switch, which is where this first went and where
        `e2e/long-context.spec.ts` caught it: that switch is *part of* the model control ("the
        modifier, beside the model it modifies"), and the spec asserts the adjacency by tabbing from
        the model picker and expecting the switch next. A control inserted there separates a thing
        from its own modifier in the tab order as well as on screen.

        So the row reads: where the work happens, what runs it, which model, that model's context
        window — and then the one control that is about *consequences* rather than about the work.

        `vendor` is passed so a row the chosen provider has no equivalent for is disabled with the
        reason on it, which is the same treatment the provider control above gives a vendor this
        machine cannot run.
      */}
      <PermissionModePicker
        vendor={draft.vendor}
        mode={draft.permissionMode}
        disabled={disabled}
        onChange={(permissionMode) => onPatch({ permissionMode })}
      />

      {/*
        The fourth control, and only for a folder whose VCS reports isolation (D9). Absent for a
        plain directory rather than disabled, because "run in a worktree" is not a thing that folder
        can ever do - and a row that grows a dead control for every non-git folder is the widening
        this decision exists to avoid.
      */}
      {showWorktree && project ? (
        // The resolved value, so a `worktree.existing:<id>` naming a worktree that has since been
        // merged or discarded reads as "new worktree" here *and* at the spawn. See the props.
        <Select dropUp value={runIn} disabled={disabled} onValueChange={(next) => onPatch({ runIn: next })}>
          <SelectTrigger aria-label={t("spawn.draft.worktreeAria")} className={TRIGGER}>
            <GitBranch className={COMPOSER_PILL_ICON} aria-hidden />
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="worktree.new">
              {t("spawn.draft.newWorktree", {
                refKind: project.vcs.refKind,
                base: project.defaultRef ?? t("spawn.draft.defaultRef"),
              })}
            </SelectItem>
            {/*
              Two renderings rather than a key with an optional tail, exactly as the dialog had it: a
              worktree that is not primary shows its ref and nothing else, so there is no sentence to
              translate.
            */}
            {worktrees.map((worktree) => (
              <SelectItem key={worktree.worktreeId} value={worktreeRunIn(worktree)}>
                {worktree.isPrimary ? t("spawn.draft.worktreePrimary", { ref: worktree.ref }) : worktree.ref}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
    </div>
  );
}

/**
 * One trigger shape for all four, and it is the **live composer's** shape too.
 *
 * This was `cn(...)` here and the same declaration again in `ComposerModelPicker`, each carrying a
 * comment about having to match the other. It is one constant now; the reasoning moved with it.
 */
const TRIGGER = COMPOSER_PILL;
