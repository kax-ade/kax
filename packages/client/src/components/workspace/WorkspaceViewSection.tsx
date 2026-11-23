import { useId } from "react";
import { useT } from "../../i18n/index.js";
import { useSessionState } from "../../react/context.js";
import { MACHINE_SESSION_PAGE_SIZES } from "../../store/machineSessionView.js";
import { useMachineRoster } from "../use-sidebar-tree.js";
import { useMachineSessionView } from "../useMachineSessionView.js";
import { Switch } from "../ui/switch.js";
import { FOCUS_RING } from "../ui/focus.js";

export function WorkspaceViewSection() {
  const t = useT();
  const { machine } = useMachineRoster();
  const view = useMachineSessionView(machine?.machineId ?? "");
  const showAutomated = useSessionState((s) => s.showAutomatedSessions);
  const setShowAutomated = useSessionState((s) => s.setShowAutomatedSessions);
  const automatedLabel = useId();

  return (
    <div className="grid gap-5">
      <div className="flex items-center justify-between gap-3">
        <span id={automatedLabel} className="text-sm">{t("settings.appearance.showAutomated")}</span>
        <Switch aria-labelledby={automatedLabel} checked={showAutomated} onCheckedChange={setShowAutomated} />
      </div>
      {machine ? (
        <div className="grid gap-4 border-t pt-4">
          <h3 className="break-words text-sm font-semibold">{machine.name}</h3>
          <Choice label={t("project.machineSwitcher.groupBy")} value={view.groupBy} onChange={view.setGroupBy}
            options={[
              ["project", t("project.machineSwitcher.groupByProject")],
              ["folder", t("project.machineSwitcher.groupByFolder")],
            ]}
            hint={t("project.machineSwitcher.groupByHint")}
          />
          <Choice label={t("project.machineSwitcher.sortBy")} value={view.sort} onChange={view.setSort}
            options={[
              ["activity", t("project.machineSwitcher.sortActivity")],
              ["created", t("project.machineSwitcher.sortCreated")],
            ]}
          />
          <Choice label={t("project.machineSwitcher.show")} value={view.window} onChange={view.setWindow}
            options={[
              ["7d", t("session.chatList.window7d")],
              ["1m", t("session.chatList.window1m")],
              ["all", t("session.chatList.windowAll")],
            ]}
          />
          <Choice label={t("project.machineSwitcher.batch")} value={view.pageSize} onChange={view.setPageSize}
            options={MACHINE_SESSION_PAGE_SIZES.map((size) => [size, String(size)])}
          />
        </div>
      ) : null}
    </div>
  );
}

function Choice<T extends string | number>({ label, value, options, onChange, hint }: {
  label: string;
  value: T;
  options: readonly (readonly [NoInfer<T>, string])[];
  onChange: (value: T) => void;
  hint?: string;
}) {
  const id = useId();
  return (
    <fieldset className="min-w-0" aria-describedby={hint ? id + "-hint" : undefined}>
      <legend className="mb-2 text-sm font-medium">{label}</legend>
      <div className="flex w-fit max-w-full flex-wrap gap-1 rounded-md bg-accent p-1">
        {options.map(([option, name]) => (
          <label key={option} className="relative block min-w-0 cursor-pointer">
            <input className="peer absolute inset-0 m-0 h-full w-full cursor-pointer opacity-0" type="radio" name={id} checked={option === value}
              onChange={() => onChange(option)} />
            <span className={`block break-words rounded px-2 py-1 text-xs text-muted-foreground hover:text-foreground peer-checked:bg-background peer-checked:font-medium peer-checked:text-foreground peer-focus-visible:ring-2 peer-focus-visible:ring-ring ${FOCUS_RING}`}>
              {name}
            </span>
          </label>
        ))}
      </div>
      {hint ? <p id={id + "-hint"} className="mt-1 text-xs text-muted-foreground">{hint}</p> : null}
    </fieldset>
  );
}
