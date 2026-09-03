import { useCallback, useEffect, useRef, useState } from "react";
import { Check, CloudOff, Puzzle, Settings2, ShieldCheck } from "lucide-react";
import type { MachinePluginStateMsg, PluginSettingFieldMsg } from "@cadre/protocol";
import { useController, useSessionState, useStoreApi } from "../../react/context.js";
import { selectLocalMachineId } from "../../store/context.js";
import { useLocale, useT, type MessageKey } from "../../i18n/index.js";
import { Input } from "../ui/input.js";
import { cn } from "../../lib/utils.js";
import { registerPluginEditor } from "../../workbench/pluginPane.js";
import { isWritable, machineAccessState, useMachineWritable } from "../MachinePermissionIcon.js";
import { Button } from "../ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.js";
import { closeWorkspacePage, getWorkspaceRoute } from "./route.js";

type PluginState = MachinePluginStateMsg;
type Contribution = PluginState["manifest"]["contributions"][number];

const KIND_KEYS: Record<Contribution["kind"], MessageKey> = {
  editor: "workspace.pluginStore.kindEditor",
  widget: "workspace.pluginStore.kindWidget",
  theme: "workspace.pluginStore.kindTheme",
  service: "workspace.pluginStore.kindService",
};

const PERMISSION_KEYS = {
  network: "workspace.pluginStore.permissionNetwork",
  storage: "workspace.pluginStore.permissionStorage",
} as const satisfies Record<PluginState["manifest"]["permissions"][number], MessageKey>;

// v1 is an intentionally curated storefront. The daemon roster can contain fixture or future
// built-ins, but listing them here would advertise products that this release does not support.
const STORE_PLUGIN_IDS = new Set(["asset-studio"]);

function contributionName(contribution: Contribution): string {
  return "title" in contribution ? contribution.title : contribution.name;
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
      return (
        <label key={field.key} className="grid gap-1 text-xs" htmlFor={id}>
          <span className="font-medium">{label}</span>
          <select
            id={id}
            className="h-8 rounded border border-input bg-background px-2 text-xs"
            value={values[field.key] ?? ""}
            disabled={disabled}
            onChange={(event) => setValues((current) => ({ ...current, [field.key]: event.target.value }))}
          >
            <option value="">{"—"}</option>
            {(field.options ?? []).map((option) => (
              <option key={option.value} value={option.value}>{localized(option.label, option.labels, locale)}</option>
            ))}
          </select>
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

/** The bundled-plugin catalog. Installation deliberately remains the daemon's existing enable bit. */
export function PluginStorePage({ preferredMachineId }: { preferredMachineId?: string }) {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const contextKind = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind);
  const localMachineId = useSessionState(selectLocalMachineId);
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const activeSession = useSessionState((s) => activeSessionId ? s.sessions.get(activeSessionId) : undefined);
  const local = contextKind === "local";
  // A preferred remote id never becomes a local authority. In the local context there is exactly
  // one addressable plugin host, so the daemon-advertised id is the only valid target.
  const machineId = local
    ? preferredMachineId === localMachineId ? preferredMachineId : localMachineId
    : undefined;
  const machine = useSessionState((s) => machineId ? s.machines.get(machineId) : undefined);
  const plugins = machine?.plugins;
  const offline = machine?.online === false;
  const writable = useMachineWritable(machineId ?? "");

  const [error, setError] = useState<string>();
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string>();
  const [switching, setSwitching] = useState(false);
  const generation = useRef(0);

  const read = useCallback(() => {
    setBusyIds(new Set());
    if (!local || !machineId || offline) return;
    const mine = ++generation.current;
    setError(undefined);
    void controller.readMachinePlugins(machineId).catch((reason: unknown) => {
      if (generation.current !== mine) return;
      setError(reason instanceof Error ? reason.message : String(reason));
    });
  }, [controller, local, machineId, offline]);

  useEffect(() => {
    read();
    return () => {
      generation.current += 1;
    };
  }, [read]);

  async function switchToLocal() {
    const requestedFrom = getWorkspaceRoute();
    setSwitching(true);
    setError(undefined);
    try {
      await controller.switchContext({ contextId: "local" });
      // Context switches do not remount the workspace page host. Close explicitly so the button
      // keeps its promise: switch contexts now, then let the user reopen the local store.
      if (getWorkspaceRoute() === requestedFrom) closeWorkspacePage();
    } catch (reason) {
      if (getWorkspaceRoute() === requestedFrom) {
        setError(t("workspace.pluginStore.switchFailed", {
          message: reason instanceof Error ? reason.message : String(reason),
        }));
      }
    } finally {
      if (getWorkspaceRoute() === requestedFrom) setSwitching(false);
    }
  }

  async function setInstalled(pluginId: string, enabled: boolean) {
    if (!machineId) return;
    const current = store.getState();
    const currentContext = current.contexts.get(current.active.contextId);
    const currentMachine = current.machines.get(machineId);
    const currentPlugin = currentMachine?.plugins?.find((plugin) => plugin.manifest.id === pluginId);
    const currentlyWritable = isWritable(machineAccessState(
      current.machineAccess.get(machineId),
      current.relayScoped,
      current.machineAccessStatus,
    ));
    // A context, permission or liveness update can land between the last paint and this event.
    // Re-check the enforcing inputs before a stale button can put a command on the wire.
    if (
      currentContext?.kind !== "local"
      || selectLocalMachineId(current) !== machineId
      || !currentMachine
      || currentMachine.online === false
      || !currentlyWritable
      || !STORE_PLUGIN_IDS.has(pluginId)
      || !currentPlugin
      || currentPlugin.enabled === enabled
    ) return;
    const mine = generation.current;
    setBusyIds((current) => new Set(current).add(pluginId));
    setError(undefined);
    try {
      await controller.setMachinePluginEnabled(machineId, pluginId, enabled);
    } catch (reason) {
      if (generation.current === mine) setError(reason instanceof Error ? reason.message : String(reason));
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

  async function openPlugin(plugin: PluginState, editor: Extract<Contribution, { kind: "editor" }>) {
    if (!machineId || !activeSession || activeSession.machineId !== machineId) return;
    const requestedFrom = getWorkspaceRoute();
    const mine = generation.current;
    setBusyIds((current) => new Set(current).add(plugin.manifest.id));
    setError(undefined);
    try {
      const api = await registerPluginEditor();
      const current = store.getState();
      const currentContext = current.contexts.get(current.active.contextId);
      const currentSession = current.activeSessionId
        ? current.sessions.get(current.activeSessionId)
        : undefined;
      const currentMachine = current.machines.get(machineId);
      const stillEnabled = currentMachine
        ?.plugins?.find((candidate) => candidate.manifest.id === plugin.manifest.id)
        ?.enabled === true;
      if (
        getWorkspaceRoute() !== requestedFrom
        || currentContext?.kind !== "local"
        || selectLocalMachineId(current) !== machineId
        || currentSession?.sessionId !== activeSession.sessionId
        || currentSession.machineId !== machineId
        || currentMachine?.online === false
        || !stillEnabled
      ) return;
      await api.open(
        { pluginId: plugin.manifest.id, contributionId: editor.id, sessionId: activeSession.sessionId },
        machineId,
        editor.title,
      );
      if (getWorkspaceRoute() === requestedFrom) closeWorkspacePage();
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

  if (!local) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="grid max-w-sm justify-items-center gap-3 text-center">
          <CloudOff className="h-8 w-8 text-muted-foreground" aria-hidden />
          <h2 className="text-base font-semibold">{t("workspace.pluginStore.localOnlyTitle")}</h2>
          <p className="text-sm text-muted-foreground">{t("workspace.pluginStore.localOnlyBody")}</p>
          {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
          <Button size="sm" disabled={switching} onClick={() => void switchToLocal()}>
            {t("workspace.pluginStore.switchToLocal")}
          </Button>
        </div>
      </div>
    );
  }

  if (!machineId || !machine) {
    return <p className="p-6 text-sm text-muted-foreground">{t("workspace.pluginStore.noLocalMachine")}</p>;
  }

  const machineName = machine.name || machineId;
  const catalogPlugins = plugins?.filter((plugin) => STORE_PLUGIN_IDS.has(plugin.manifest.id)) ?? [];
  const selected = catalogPlugins.find((plugin) => plugin.manifest.id === selectedId);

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

  const actionButtons = (plugin: PluginState) => {
    const editor = plugin.manifest.contributions.find(
      (contribution): contribution is Extract<Contribution, { kind: "editor" }> => contribution.kind === "editor",
    );
    const busy = busyIds.has(plugin.manifest.id);
    const pendingKey = plugin.enabled
      ? "workspace.pluginStore.uninstalling"
      : "workspace.pluginStore.installing";
    const actionLabel = busy
      ? t(pendingKey)
      : t(plugin.enabled ? "workspace.pluginStore.uninstall" : "workspace.pluginStore.install");
    const actionAria = busy
      ? t(
        plugin.enabled ? "workspace.pluginStore.statusUninstalling" : "workspace.pluginStore.statusInstalling",
        { plugin: plugin.manifest.name },
      )
      : t(
        plugin.enabled ? "workspace.pluginStore.uninstallAria" : "workspace.pluginStore.installAria",
        { plugin: plugin.manifest.name },
      );
    const canOpen = plugin.enabled
      && !offline
      && !busy
      && editor !== undefined
      && activeSession?.machineId === machineId;
    return (
      <>
        <Button
          size="sm"
          variant={plugin.enabled ? "outline" : "default"}
          disabled={!writable || offline || busy}
          aria-label={actionAria}
          aria-busy={busy}
          onClick={() => void setInstalled(plugin.manifest.id, !plugin.enabled)}
        >
          {actionLabel}
        </Button>
        {canOpen ? (
          <Button
            size="sm"
            variant="outline"
            aria-label={t("workspace.pluginStore.openAria", { plugin: plugin.manifest.name })}
            onClick={() => void openPlugin(plugin, editor)}
          >
            {t("workspace.pluginStore.open")}
          </Button>
        ) : null}
      </>
    );
  };

  return (
    <div className="scrollbar-monaco h-full overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto grid max-w-5xl gap-5">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <p className="text-sm text-muted-foreground">{t("workspace.pluginStore.lead")}</p>
            <p className="mt-1 text-xs font-medium text-foreground">{t("workspace.pluginStore.machine", { machine: machineName })}</p>
          </div>
          {offline ? (
            <span className="rounded-full bg-accent px-2 py-1 text-xs text-muted-foreground">
              {t("workspace.pluginStore.offlineBadge")}
            </span>
          ) : null}
        </div>

        {offline ? <p className="text-xs text-muted-foreground">{t("workspace.pluginStore.offline", { machine: machineName })}</p> : null}
        {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}

        {catalogPlugins.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("workspace.pluginStore.empty")}</p>
        ) : (
          <ul className="grid gap-3 md:grid-cols-2" aria-label={t("workspace.page.pluginsTitle")}>
            {catalogPlugins.map((plugin) => {
              const availability = offline
                ? t("workspace.pluginStore.offlineBadge")
                : !writable
                  ? t("workspace.pluginStore.unavailable")
                  : undefined;
              return (
                <li key={plugin.manifest.id}>
                  <article className="flex h-full flex-col rounded-lg bg-background p-4 shadow-sm">
                    <span className="sr-only" role="status" aria-live="polite">
                      {t(
                        busyIds.has(plugin.manifest.id)
                          ? plugin.enabled
                            ? "workspace.pluginStore.statusUninstalling"
                            : "workspace.pluginStore.statusInstalling"
                          : plugin.enabled
                            ? "workspace.pluginStore.statusInstalled"
                            : "workspace.pluginStore.statusNotInstalled",
                        { plugin: plugin.manifest.name },
                      )}
                    </span>
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={t("workspace.pluginStore.details", { plugin: plugin.manifest.name })}
                      onClick={() => setSelectedId(plugin.manifest.id)}
                    >
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
                        <Puzzle className="h-5 w-5" aria-hidden />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium">{plugin.manifest.name}</span>
                          <span className="rounded-full bg-accent px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {t("workspace.pluginStore.official")}
                          </span>
                          {plugin.enabled ? (
                            <span className="rounded-full bg-accent px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              {t("workspace.pluginStore.installed")}
                            </span>
                          ) : null}
                          {availability ? (
                            <span className="rounded-full bg-accent px-1.5 py-0.5 text-[10px] text-muted-foreground">{availability}</span>
                          ) : null}
                        </span>
                        {plugin.manifest.description ? (
                          <span className="mt-1 line-clamp-2 block text-xs text-muted-foreground">{plugin.manifest.description}</span>
                        ) : null}
                        <span className="mt-2 flex flex-wrap gap-1">
                          {plugin.manifest.contributions.map((contribution) => (
                            <span key={contribution.id} className="rounded bg-accent px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              {t(KIND_KEYS[contribution.kind])}
                            </span>
                          ))}
                        </span>
                      </span>
                    </button>
                    <div className="mt-4 flex items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground">{t("workspace.pluginStore.version", { version: plugin.manifest.version })}</span>
                      <div className="flex gap-2">{actionButtons(plugin)}</div>
                    </div>
                  </article>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <Dialog open={selected !== undefined} onOpenChange={(open) => { if (!open) setSelectedId(undefined); }}>
        {selected ? (
          <DialogContent className="left-auto right-0 top-0 h-dvh max-h-none w-full max-w-md translate-x-0 translate-y-0 content-start gap-0 overflow-y-auto rounded-none p-0 sm:rounded-l-lg sm:rounded-r-none">
            <DialogHeader className="border-b border-border p-5 pr-12 text-left">
              <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-lg bg-primary text-primary-foreground">
                <Puzzle className="h-5 w-5" aria-hidden />
              </div>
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
                <ul className="mt-2 flex flex-wrap gap-1.5">
                  {selected.manifest.permissions.map((permission) => (
                    <li key={permission} className="rounded bg-accent px-2 py-1 text-xs text-muted-foreground">
                      {t(PERMISSION_KEYS[permission])}
                    </li>
                  ))}
                </ul>
              </section>

              {(selected.manifest.settings?.length ?? 0) > 0 ? (
                <PluginSettingsForm machineId={machineId} plugin={selected} writable={writable && !offline} />
              ) : null}

              <section aria-labelledby="plugin-store-contributions">
                <h3 id="plugin-store-contributions" className="text-sm font-medium">{t("workspace.pluginStore.contributions")}</h3>
                <ul className="mt-2 grid gap-2">
                  {selected.manifest.contributions.map((contribution) => (
                    <li key={contribution.id} className="flex items-center justify-between gap-3 rounded-md bg-accent px-3 py-2 text-xs">
                      <span className="min-w-0 truncate">{contributionName(contribution)}</span>
                      <span className="shrink-0 text-muted-foreground">{t(KIND_KEYS[contribution.kind])}</span>
                    </li>
                  ))}
                </ul>
              </section>

              {selected.enabled
                && selected.manifest.contributions.some((contribution) => contribution.kind === "editor")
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
