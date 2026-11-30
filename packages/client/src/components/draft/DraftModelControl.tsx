import { useId, useMemo } from "react";
import { PROVIDERS } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { useSessionState } from "../../react/context.js";
import type { DraftChat } from "../../store/drafts.js";
import { ModelEffortPicker } from "../ModelEffortPicker.js";
import type { MachineAdvertisement } from "../SpawnModeChoice.js";
import { modelOptionFor, shownModelOptions, withoutHiddenModels, type ModelOption } from "../useAvailableModels.js";
import { useEndpointModels, useProbedProviders } from "../useEndpointModels.js";
import { DRAFT_VENDORS } from "./draftSpawn.js";
import { vendorSelectable } from "./vendorSelectable.js";

export function DraftModelControl({ draft, machine, models, model, disabled, onPatch, onConfigureProviders }: {
  draft: DraftChat;
  machine: MachineAdvertisement | undefined;
  models: readonly ModelOption[];
  model: string | undefined;
  disabled: boolean;
  onPatch: (patch: Partial<DraftChat>) => void;
  onConfigureProviders: () => void;
}) {
  const t = useT();
  const whyId = useId();
  const { machineId, vendor } = draft;
  const selected = modelOptionFor(models, model);
  const atLongContext = model !== undefined && selected?.longContextId === model;
  const endpoint = useEndpointModels(machineId, vendor, !disabled && models.length > 0);
  const probes = useProbedProviders(machineId, machineId !== "")?.providers;
  const hiddenSources = useSessionState((s) => vendor === undefined ? undefined : s.hiddenModelSources[vendor]);
  const hiddenModels = useSessionState((s) => vendor === undefined ? undefined : s.hiddenModels[machineId]?.[vendor]);
  const effort = useSessionState((s) => draft.effort ?? (vendor === undefined ? undefined : s.effortByVendor[vendor]));
  const menu = useMemo(() => withoutHiddenModels(
    shownModelOptions(models, hiddenSources, selected?.id, endpoint.served, vendor),
    hiddenModels, selected?.id, vendor,
  ), [models, hiddenSources, hiddenModels, selected?.id, endpoint.served, vendor]);
  const options = DRAFT_VENDORS.map((candidate) => {
    const verdict = vendorSelectable(machine, probes, candidate);
    const description = verdict.reason === undefined ? undefined : verdict.reason === "testing"
      ? t("spawn.draft.vendorTesting")
      : `${t("spawn.draft.vendorUnavailable", { vendor: PROVIDERS[candidate].label })}. ${verdict.detail ?? t("spawn.draft.vendorUnusable")}`;
    return { vendor: candidate, disabled: disabled || !verdict.selectable,
      ...(description === undefined ? {} : { description }) };
  });
  return (
    <ModelEffortPicker
      machineId={machineId}
      vendor={vendor}
      model={selected}
      models={models}
      menu={menu}
      endpoint={endpoint}
      label={selected === undefined ? t("session.transcript.modelPlaceholder")
        : atLongContext ? t("session.transcript.longContextPill", { model: selected.label }) : selected.label}
      effort={effort}
      writable={!disabled}
      modelDisabled={disabled || vendor === undefined || !vendorSelectable(machine, probes, vendor).selectable}
      why={undefined}
      whyId={whyId}
      atLongContext={atLongContext}
      openRequest={0}
      onModel={(row, long) => onPatch({ model: long ? row.longContextId ?? row.id : row.id })}
      onEffort={(effort) => onPatch({ effort })}
      providers={{
        available: !disabled,
        options,
        select: (vendor, model) => onPatch({ vendor, model, effort: undefined }),
        selectProfile: () => {},
      }}
      onConfigureProviders={onConfigureProviders}
    />
  );
}
