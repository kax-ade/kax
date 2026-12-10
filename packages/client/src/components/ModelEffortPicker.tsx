import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronUp } from "lucide-react";
import type { ProviderForkControls } from "./branch/ProviderForkPicker.js";
import { ProviderIcon } from "./ProviderIcon.js";
import { VENDOR_LABELS } from "./machine/sections.js";
import type { Vendor } from "@cadre/protocol";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { COMPOSER_PILL } from "./composer-chrome.js";
import { DEFAULT_EFFORT, cliEffortLevels, effortLabel, effortLevelsFor, effortOffered, modelDefaultEffort } from "./effort.js";
import { EffortPanel } from "./EffortPanel.js";
import { familyKey } from "./ModelMenuGroups.js";
import { groupModelOptions, modelFamily, optionFamily } from "./modelFamily.js";
import { longContextKeys, ModelRowAside } from "./ModelRowAside.js";
import { useAvailableModels, shownModelOptions, withoutHiddenModels, type ModelOption } from "./useAvailableModels.js";
import { useSessionState } from "../react/context.js";
import { useEndpointModels } from "./useEndpointModels.js";
import type { EndpointModels } from "./useEndpointModels.js";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.js";
import { FOCUS_RING_INSET } from "./ui/focus.js";
import { selectTriggerVariants } from "./ui/select.js";
import { Tooltip } from "./ui/tooltip.js";

/** One popup for the next message's model and effort, following Gear Zero's two views. */
export function ModelEffortPicker({ vendor, model, models, menu: currentMenu, endpoint: currentEndpoint, label, effort, showDefaultEffort = false, writable, machineId = "",
  modelDisabled: currentModelDisabled, why, whyId, atLongContext, openRequest, onModel, onEffort, providers, onConfigureProviders }: {
  providers?: ProviderForkControls;
  onConfigureProviders?: () => void;
  machineId?: string;
  vendor: Vendor | undefined;
  model: ModelOption | undefined;
  models: readonly ModelOption[];
  menu: readonly ModelOption[];
  endpoint: EndpointModels;
  label: string;
  effort: string | undefined;
  showDefaultEffort?: boolean;
  writable: boolean;
  modelDisabled: boolean;
  why: string | undefined;
  whyId: string;
  atLongContext: boolean;
  openRequest: number;
  onModel: (row: ModelOption, longContext: boolean) => void;
  onEffort: (level: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"effort" | "models">("effort");
  const [browsedVendor, setBrowsedVendor] = useState<Vendor>();
  const listVendor = browsedVendor ?? vendor;
  const otherProvider = listVendor !== vendor;
  const otherModels = useAvailableModels(machineId, listVendor);
  const otherEndpoint = useEndpointModels(machineId, listVendor, otherProvider && open);
  const hiddenSources = useSessionState((s) => listVendor === undefined ? undefined : s.hiddenModelSources[listVendor]);
  const hiddenModels = useSessionState((s) => listVendor === undefined ? undefined : s.hiddenModels[machineId]?.[listVendor]);
  const endpoint = otherProvider ? otherEndpoint : currentEndpoint;
  const menu = otherProvider ? withoutHiddenModels(shownModelOptions(otherModels.filter((row) => listVendor !== undefined
    && (optionFamily(row, listVendor) === listVendor || (row.source === "custom" && modelFamily(row.id) === undefined))),
    hiddenSources, undefined, endpoint.served, listVendor), hiddenModels, undefined, listVendor) : currentMenu;
  const modelDisabled = otherProvider ? providers?.available !== true : currentModelDisabled;
  const providerProfiles = providers?.profiles?.filter((profile) => Boolean(profile.baseUrl?.trim()) || profile.hasToken) ?? [];

  const rowPrefix = useId();
  const [activeId, setActiveId] = useState<string>();
  const typeahead = useRef({ text: "", at: 0 });
  const panel = useRef<HTMLDivElement>(null);

  const lastRequest = useRef(openRequest);
  const levels = effortLevelsFor(vendor, model, cliEffortLevels(models));
  const choice = effort ?? DEFAULT_EFFORT;
  const hasEffort = showDefaultEffort || levels.length > 0 || choice !== DEFAULT_EFFORT;
  const defaultLevel = modelDefaultEffort(model);
  const current = choice === DEFAULT_EFFORT ? defaultLevel ?? DEFAULT_EFFORT : choice;
  const unsupportedEffort = !effortOffered(choice, model);
  const showEffort = view === "effort";
  const canOpen = !currentModelDisabled || (hasEffort && writable) || providers?.available === true;
  const activeRow = menu.find((row) => row.id === activeId) ?? menu.find((row) => row.id === model?.id) ?? menu[0];
  const groups = listVendor === undefined ? [{ family: undefined, options: menu }] : groupModelOptions(menu, listVendor);
  useEffect(() => {
    if (lastRequest.current === openRequest) return;
    lastRequest.current = openRequest;
    if (canOpen) { typeahead.current = { text: "", at: 0 }; setBrowsedVendor(undefined); setView("effort"); setOpen(true); }
  }, [openRequest, canOpen]);
  useEffect(() => {
    if (open && !showEffort) {
      const selected = panel.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? panel.current?.querySelector<HTMLElement>('[role="option"]');
      selected?.focus();
      selected?.scrollIntoView?.({ block: "nearest" });
    }
  }, [open, showEffort, model?.id, listVendor]);
  useEffect(() => {
    if (!open || showEffort || activeId === undefined || menu.some((row) => row.id === activeId)) return;
    setActiveId(activeRow?.id);
    const row = Array.from(panel.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])
      .find((entry) => entry.getAttribute("data-value") === activeRow?.id);
    row?.focus();
  }, [open, showEffort, activeId, activeRow?.id, menu]);
  const pick = (row: ModelOption, longContext: boolean) => {
    if (modelDisabled) return;
    if (otherProvider && listVendor !== undefined) providers?.select(listVendor, longContext ? row.longContextId ?? row.id : row.id);
    else onModel(row, longContext);
    // Wait for the daemon's model report before displaying its effort capabilities.
    setOpen(false);
  };
  return <Popover open={open} onOpenChange={(next) => { setOpen(next); typeahead.current = { text: "", at: 0 }; if (next) { setBrowsedVendor(undefined); setView(vendor === undefined && providers ? "models" : "effort"); } }}>
    <Tooltip label={why ?? (unsupportedEffort ? t("spawn.effort.notOffered") : undefined)}>
      <PopoverTrigger data-testid="composer-model" aria-label={t("session.transcript.modelAria")}
        disabled={!canOpen} aria-describedby={why === undefined ? undefined : whyId}
        className={cn(selectTriggerVariants(), COMPOSER_PILL)}>
        <ProviderIcon vendor={vendor} className="mr-1 opacity-70" />
        <span className="truncate">{label}</span>
        {hasEffort ? <div className="inline-grid shrink-0 font-normal text-muted-foreground"><span data-testid="composer-model-effort" className="col-start-1 row-start-1">{effortLabel(current, t)}</span>{[DEFAULT_EFFORT, ...levels].map((level) => <span key={level} aria-hidden className="invisible col-start-1 row-start-1">{effortLabel(level, t)}</span>)}</div> : null}
        <ChevronUp className="size-4 shrink-0 opacity-50" aria-hidden />
      </PopoverTrigger>
    </Tooltip>
    <PopoverContent ref={panel} side="top" align="end" sideOffset={8}
      initialFocus={() => panel.current?.querySelector<HTMLElement>('[role="slider"]:not([aria-disabled="true"])') ?? panel.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? panel.current?.querySelector<HTMLElement>('[role="option"]') ?? panel.current?.querySelector<HTMLElement>('.effort-panel button[data-effort-models]') ?? true}
      aria-label={t("session.transcript.modelPlaceholder")} className="w-[300px] max-w-[calc(100vw-16px)] p-1.5"
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); } }}>
      {showEffort ? <div><EffortPanel defaultLevel={defaultLevel} levels={levels} current={current} atDefault={choice === DEFAULT_EFFORT}
        defaultDetail={defaultLevel === undefined ? t("spawn.effort.defaultDetail") : t("spawn.effort.modelDefault", { level: effortLabel(defaultLevel, t) })}
        disabled={!writable} modelPrefix={<ProviderIcon vendor={vendor} />}
        modelName={label} onModels={() => { typeahead.current = { text: "", at: 0 }; setView("models"); }} onChange={onEffort} />{unsupportedEffort ? <p role="status" className="px-2 pb-2 text-center text-2xs text-muted-foreground">{t("spawn.effort.notOffered")}</p> : null}</div> : <div>
        <button type="button" className="mb-1 flex items-center gap-1 rounded-sm px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
          onClick={() => setView("effort")}><ChevronLeft className="size-3" aria-hidden />{t("spawn.effort.aria")}</button>
        {modelDisabled && why ? <p className="px-2 py-1 text-xs text-muted-foreground">{why}</p> : null}
        <div className="model-provider-columns">
          {providers ? <nav className="model-provider-rail" aria-label={t("session.transcript.providerAria")}>
            {providers.options.map((entry) => <div key={entry.vendor} className="model-provider-cell">
              <button type="button" aria-label={VENDOR_LABELS[entry.vendor]} aria-current={entry.vendor === listVendor ? "true" : undefined}
                aria-describedby={entry.description === undefined ? undefined : `${rowPrefix}-provider-${entry.vendor}`}
                disabled={entry.disabled} className="model-provider-choice" onClick={() => {
                  setBrowsedVendor(entry.vendor); setActiveId(undefined); typeahead.current = { text: "", at: 0 };
                }}>
                <ProviderIcon vendor={entry.vendor} /><span className="model-provider-name">{VENDOR_LABELS[entry.vendor]}</span>
              </button>
              {entry.description === undefined ? null : (
                <p id={`${rowPrefix}-provider-${entry.vendor}`} className="break-words px-2 text-2xs text-muted-foreground">{entry.description}</p>
              )}
              {entry.vendor === vendor && providerProfiles.length > 0 ? (
                <div className="ml-5 flex flex-col gap-0.5">
                  {providerProfiles.map((profile) => (
                    <button
                      key={profile.id}
                      type="button"
                      aria-label={profile.name}
                      aria-current={profile.id === providers.selectedProfileId ? "true" : undefined}
                      disabled={!providers.available}
                      className="truncate rounded-sm px-2 py-0.5 text-left text-2xs text-muted-foreground hover:bg-accent"
                      onClick={() => providers.selectProfile(profile.id)}
                    >
                      {profile.name}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>)}
          </nav> : null}
        <div className="model-provider-models scrollbar-monaco min-w-0" role="listbox" aria-label={t("session.transcript.modelPlaceholder")} onPointerMove={(event) => event.currentTarget.setAttribute("data-input", "pointer")} onKeyDown={(event) => {
          event.currentTarget.setAttribute("data-input", "keyboard");
          const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]:not([aria-disabled="true"])'));
          if (rows.length === 0) return;
          const at = rows.indexOf(document.activeElement as HTMLElement);
          const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : event.key === "ArrowDown" ? (at + 1) % rows.length : event.key === "ArrowUp" ? (at - 1 + rows.length) % rows.length : undefined;
          if (next !== undefined) { event.preventDefault(); rows[next]?.focus(); return; }
          if (event.key.length === 1 && event.key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
            const now = Date.now();
            const text = (now - typeahead.current.at < 700 ? typeahead.current.text : "") + event.key.toLocaleLowerCase();
            typeahead.current = { text, at: now };
            const prefix = [...text].every((letter) => letter === text[0]) ? text[0]! : text;
            const ordered = [...rows.slice(at + 1), ...rows.slice(0, at + 1)];
            const match = ordered.find((row) => row.getAttribute("aria-label")?.toLocaleLowerCase().startsWith(prefix));
            if (match) { event.preventDefault(); match.focus(); }
          }
        }}>
          {groups.map((group, index) => <div key={group.family ?? "other"} role={groups.length > 1 ? "group" : undefined} data-model-family={groups.length > 1 ? group.family ?? "other" : undefined}>
            {groups.length > 1 ? <div className={cn("px-2 py-1 text-xs text-muted-foreground", index > 0 && "mt-1 border-t border-border")}>{t(familyKey(group.family))}</div> : null}
            {group.options.map((row) => <div key={row.id} data-value={row.id} role="option" aria-describedby={[listVendor === undefined ? undefined : `${rowPrefix}-${encodeURIComponent(row.id)}-aside`, row.description === undefined ? undefined : `${rowPrefix}-${encodeURIComponent(row.id)}-description`].filter(Boolean).join(" ")} aria-label={row.label} aria-selected={!otherProvider && row.id === model?.id} aria-disabled={modelDisabled}
              tabIndex={!modelDisabled && row.id === activeRow?.id ? 0 : -1} className={cn("group flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-xs outline-none hover:bg-accent focus:bg-accent aria-disabled:opacity-50 [[data-input=pointer]_&]:[outline:none]", FOCUS_RING_INSET)}
              onPointerMove={(event) => { if (!modelDisabled) event.currentTarget.focus(); }}
              onFocus={(event) => { setActiveId(row.id); event.currentTarget.setAttribute("data-highlighted", ""); }}
              onBlur={(event) => event.currentTarget.removeAttribute("data-highlighted")}
              onClick={() => pick(row, false)} onKeyDown={(event) => {
                if (modelDisabled) return;
                longContextKeys(row, (on) => pick(row, on))?.(event);
                if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pick(row, false); }
              }}>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-baseline gap-2"><span className="min-w-0 truncate">{row.label}</span>
                  {listVendor === undefined ? null : <span id={`${rowPrefix}-${encodeURIComponent(row.id)}-aside`} className="ml-auto min-w-0 shrink-[4] truncate"><ModelRowAside vendor={listVendor} option={row} endpoint={endpoint} on={atLongContext && !otherProvider && row.id === model?.id} onLongContext={(on) => pick(row, on)} /></span>}
                </span>
                {row.description ? (
                  <Tooltip label={row.description} anchorClassName="block min-w-0">
                    <span id={`${rowPrefix}-${encodeURIComponent(row.id)}-description`} className="line-clamp-1 text-2xs text-muted-foreground">{row.description}</span>
                  </Tooltip>
                ) : null}
              </span>
              {!otherProvider && row.id === model?.id ? <Check className="size-3 shrink-0" aria-hidden /> : null}
            </div>)}
          </div>)}
        </div>
        </div>
        {onConfigureProviders ? (
          <button type="button" className="mt-1 w-full rounded-sm px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent"
            onClick={() => { setOpen(false); onConfigureProviders(); }}>
            {t("spawn.draft.configureProviders")}
          </button>
        ) : null}
      </div>}
    </PopoverContent>
  </Popover>;
}
