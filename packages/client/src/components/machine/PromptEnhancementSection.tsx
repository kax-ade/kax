/**
 * Machine settings › **Prompt enhancement** (#1001): whether the composer offers *Enhance prompt* for
 * chats on this machine, which of the machine's own models rewrites the draft, and an optional
 * instruction added to the built-in one.
 *
 * Beside Providers, because it is a provider setting in all but name: it chooses a model that this
 * machine's provider sign-in pays for. Stored by **the machine's daemon** (`~/.cadre/config.json`,
 * next to #733's executable choice), so it follows the machine rather than this window, and every
 * window's composer changes together when it is saved -- the daemon broadcasts the write.
 *
 * Owner only, like every machine setting the daemon stores: the daemon refuses anyone else, and here
 * the controls are disabled with the sentence that says who may. The model list is the one the
 * new-chat picker offers (`useAvailableModels`), plus a free-text id for anything it does not list.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { PROVIDER_IDS, providerCan, type PromptEnhancementSettingsMsg, type Vendor } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { useLocalMachineId } from "../../store/localMachine.js";
import type { PromptEnhancementSnapshot } from "../../store/context.js";
import { useMachineManageable } from "../MachinePermissionIcon.js";
import { useAvailableModels } from "../useAvailableModels.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { Switch } from "../ui/switch.js";
import { Textarea } from "../ui/textarea.js";
import { VENDOR_LABELS } from "./sections.js";
import { ProviderLabel } from "../ProviderIcon.js";

/** The providers an enhancement can run on: the daemon refuses any other (`prompt_enhance::supported`). */
export const ENHANCEMENT_VENDORS: readonly Vendor[] = PROVIDER_IDS.filter((vendor) => providerCan(vendor, "promptEnhancement"));

/** Radix `Select` refuses an empty value, so "no model id" and "custom" need sentinels. */
const DEFAULT_MODEL = "__provider-default__";
const CUSTOM_MODEL = "__custom__";

/** The daemon's `INSTRUCTION_MAX_CHARS`. */
const INSTRUCTION_MAX = 2000;

interface Form {
  enabled: boolean;
  vendor: Vendor;
  /** `DEFAULT_MODEL`, `CUSTOM_MODEL`, or a listed model id. */
  choice: string;
  custom: string;
  instruction: string;
}

/**
 * What the form shows for a stored snapshot. A machine that never chose a provider opens on Claude,
 * the alpha's first vendor, with the model left to the provider -- nothing is stored until Save.
 */
function formFor(snapshot: PromptEnhancementSnapshot, listed: (vendor: Vendor) => readonly string[]): Form {
  const { settings } = snapshot;
  const vendor = settings.vendor ?? "claude";
  const model = settings.model;
  const choice = model === undefined ? DEFAULT_MODEL : listed(vendor).includes(model) ? model : CUSTOM_MODEL;
  return {
    enabled: settings.enabled,
    vendor,
    choice,
    custom: choice === CUSTOM_MODEL ? (model ?? "") : "",
    instruction: settings.instruction ?? "",
  };
}

function settingsFor(form: Form): PromptEnhancementSettingsMsg {
  const model = form.choice === DEFAULT_MODEL ? undefined : form.choice === CUSTOM_MODEL ? form.custom.trim() : form.choice;
  const instruction = form.instruction.trim();
  return {
    enabled: form.enabled,
    vendor: form.vendor,
    ...(model === undefined || model === "" ? {} : { model }),
    ...(instruction === "" ? {} : { instruction }),
  };
}

export function PromptEnhancementSection({ machineId }: { machineId: string; machineName: string }) {
  const t = useT();
  const deniedId = useId();
  const controller = useController();
  const localMachineId = useLocalMachineId();
  const manageable = useMachineManageable(machineId);
  const mayChange = machineId === localMachineId ? true : manageable;
  // The row, not `usePromptEnhancement`: this page makes its own read below (so it can say why one
  // failed and offer a retry), and a second automatic read beside it would only race it.
  const snapshot = useSessionState((s) => s.machines.get(machineId)?.promptEnhancement);
  const claudeModels = useAvailableModels(machineId, "claude");
  const codexModels = useAvailableModels(machineId, "codex");
  const listed = useCallback(
    (vendor: Vendor) =>
      (vendor === "claude" ? claudeModels : codexModels)
        // The picker's own `default` is the provider default, which the sentinel already offers.
        .filter((option) => option.id !== "default")
        .map((option) => option.id),
    [claudeModels, codexModels],
  );
  const [form, setForm] = useState<Form | undefined>(undefined);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState(false);
  /** Why the read failed: an old daemon (it never answers) or anything else, which can be retried. */
  const [readFailure, setReadFailure] = useState<{ tooOld: boolean; message: string } | undefined>(undefined);
  /**
   * The version the form's values came from. Saved with the form, **not** the latest snapshot's, so a
   * broadcast of somebody else's change while this form is being edited makes the save a conflict
   * rather than silently overwriting it. (Raised by an independent review.)
   */
  const [baseVersion, setBaseVersion] = useState<string | undefined>(undefined);
  const [readNonce, setReadNonce] = useState(0);
  const generation = useRef(0);
  const writeInFlight = useRef(false);

  // Read on mount, so the page shows the machine's own answer rather than whatever a composer last
  // cached -- and learns when the machine cannot answer at all.
  useEffect(() => {
    const mine = ++generation.current;
    setReadFailure(undefined);
    void controller.readPromptEnhancement(machineId).catch((err: unknown) => {
      if (generation.current !== mine) return;
      const message = err instanceof Error ? err.message : String(err);
      // A daemon that predates the feature drops the command, so the read times out; anything else
      // is a failure to reach the machine, which a retry can fix.
      setReadFailure({ tooOld: /timeout/.test(message), message });
    });
    return () => {
      generation.current += 1;
    };
  }, [controller, machineId, readNonce]);

  // Follow the machine while the reader has not started editing: another window's save arrives here
  // as a broadcast and replaces the form, and an edit in progress is never overwritten by one.
  useEffect(() => {
    if (snapshot === undefined || dirty) return;
    setForm(formFor(snapshot, listed));
    setBaseVersion(snapshot.version);
  }, [snapshot, dirty, listed]);

  const edit = (patch: Partial<Form>) => {
    setForm((current) => (current === undefined ? current : { ...current, ...patch }));
    setDirty(true);
    setSaved(false);
    setError(undefined);
  };

  const save = async () => {
    if (writeInFlight.current || form === undefined || snapshot === undefined) return;
    writeInFlight.current = true;
    const mine = ++generation.current;
    setBusy(true);
    setError(undefined);
    try {
      const next = await controller.writePromptEnhancement(machineId, settingsFor(form), baseVersion ?? snapshot.version);
      if (generation.current !== mine) return;
      setForm(formFor(next, listed));
      setBaseVersion(next.version);
      setDirty(false);
      setSaved(true);
    } catch (err: unknown) {
      if (generation.current !== mine) return;
      const message = err instanceof Error ? err.message : String(err);
      setError(t("machine.promptEnhancement.writeFailed", { message }));
      /*
        A **conflict** puts the page back on what the machine now holds -- that is the point of the
        refusal. Any other failure (a dropped connection, a timeout) keeps the reader's edits on
        screen, so pressing Save again is all it takes. (Raised by an independent review.)
      */
      if (/changed while you were editing/.test(message)) {
        /*
          Stay locked until the machine's current settings have been read *and* adopted, so the
          reader cannot start editing on top of the stale baseline again. (Raised by an independent
          review.)
        */
        setDirty(false);
        try {
          const current = await controller.readPromptEnhancement(machineId);
          if (generation.current !== mine) return;
          setForm(formFor(current, listed));
          setBaseVersion(current.version);
        } catch (readErr: unknown) {
          if (generation.current !== mine) return;
          setError(t("machine.promptEnhancement.readFailed", {
            message: readErr instanceof Error ? readErr.message : String(readErr),
          }));
        }
      }
    } finally {
      writeInFlight.current = false;
      setBusy(false);
    }
  };

  // The page header already names the section, so this says only what it does and who pays.
  const heading = <p className="text-xs text-muted-foreground">{t("machine.promptEnhancement.hint")}</p>;

  if (snapshot === undefined || form === undefined) {
    return (
      <div className="flex flex-col gap-3 text-sm" data-testid="prompt-enhancement-settings">
        {heading}
        {readFailure === undefined ? (
          <p role="status" className="text-xs text-muted-foreground">
            {t("machine.promptEnhancement.checking")}
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {/* A timeout is what an older daemon produces, but also what a slow link produces, so it
                is worded as a possibility and offers the same Retry. (Raised by an independent review.) */}
            <p role="alert" className="text-xs text-destructive">
              {readFailure.tooOld
                ? t("machine.promptEnhancement.unsupported")
                : t("machine.promptEnhancement.readFailed", { message: readFailure.message })}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => setReadNonce((n) => n + 1)}>
              {t("machine.promptEnhancement.retry")}
            </Button>
          </div>
        )}
      </div>
    );
  }

  const locked = busy || !mayChange;
  const models = listed(form.vendor);
  const customInvalid = form.choice === CUSTOM_MODEL && form.custom.trim() === "";
  // What the composer will do with the settings as *stored* -- not with the unsaved form.
  const status =
    snapshot.ready
      ? { kind: "ready" as const, text: t("machine.promptEnhancement.ready") }
      : snapshot.blocked === "provider-missing"
        ? {
            kind: "blocked" as const,
            text: t("machine.promptEnhancement.blockedProviderMissing", {
              provider: VENDOR_LABELS[snapshot.settings.vendor ?? form.vendor],
            }),
          }
        : snapshot.blocked === "no-model"
          ? { kind: "blocked" as const, text: t("machine.promptEnhancement.blockedNoModel") }
          : undefined;

  return (
    <div className="flex flex-col gap-4 text-sm" data-testid="prompt-enhancement-settings">
      {heading}
      {!mayChange ? (
        <p id={deniedId} className="text-xs text-muted-foreground">
          {t("machine.promptEnhancement.denied")}
        </p>
      ) : null}

      <label className="flex items-center gap-3 text-xs">
        <Switch
          checked={form.enabled}
          disabled={locked}
          aria-label={t("machine.promptEnhancement.enabledAria")}
          aria-describedby={mayChange ? undefined : deniedId}
          onCheckedChange={(enabled) => edit({ enabled })}
        />
        <span className="font-medium">{t("machine.promptEnhancement.enabled")}</span>
      </label>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">{t("machine.promptEnhancement.provider")}</span>
          <Select
            value={form.vendor}
            disabled={locked}
            onValueChange={(vendor) => edit({ vendor: vendor as Vendor, choice: DEFAULT_MODEL, custom: "" })}
          >
            <SelectTrigger aria-label={t("machine.promptEnhancement.providerAria")} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ENHANCEMENT_VENDORS.map((vendor) => (
                <SelectItem key={vendor} value={vendor}>
                  <ProviderLabel machineId={machineId} vendor={vendor} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">{t("machine.promptEnhancement.model")}</span>
          <Select value={form.choice} disabled={locked} onValueChange={(choice) => edit({ choice })}>
            <SelectTrigger aria-label={t("machine.promptEnhancement.modelAria")} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT_MODEL}>{t("machine.promptEnhancement.modelDefault")}</SelectItem>
              {models.map((id) => (
                <SelectItem key={id} value={id}>
                  <span className="font-mono text-xs">{id}</span>
                </SelectItem>
              ))}
              <SelectItem value={CUSTOM_MODEL}>{t("machine.promptEnhancement.modelCustom")}</SelectItem>
            </SelectContent>
          </Select>
          {form.choice === CUSTOM_MODEL ? (
            <Input
              aria-label={t("machine.promptEnhancement.customAria")}
              placeholder={t("machine.promptEnhancement.customPlaceholder")}
              value={form.custom}
              disabled={locked}
              maxLength={200}
              className="h-8 font-mono text-xs md:text-xs"
              onChange={(event) => edit({ custom: event.target.value })}
            />
          ) : null}
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-muted-foreground">{t("machine.promptEnhancement.instruction")}</span>
        <Textarea
          aria-label={t("machine.promptEnhancement.instructionAria")}
          placeholder={t("machine.promptEnhancement.instructionPlaceholder")}
          value={form.instruction}
          disabled={locked}
          maxLength={INSTRUCTION_MAX}
          rows={3}
          className="text-xs"
          onChange={(event) => edit({ instruction: event.target.value })}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          size="sm"
          aria-label={t("machine.promptEnhancement.saveAria")}
          disabled={locked || !dirty || customInvalid}
          onClick={() => void save()}
        >
          {t("machine.promptEnhancement.save")}
        </Button>
        {saved ? (
          <span role="status" className="text-xs text-muted-foreground">
            {t("machine.promptEnhancement.saved")}
          </span>
        ) : null}
        {error !== undefined ? (
          <span role="alert" className="text-xs text-destructive">
            {error}
          </span>
        ) : null}
      </div>

      {status !== undefined ? (
        <p
          role="status"
          data-testid="prompt-enhancement-status"
          className={status.kind === "blocked" ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
        >
          {status.text}
        </p>
      ) : null}
    </div>
  );
}
