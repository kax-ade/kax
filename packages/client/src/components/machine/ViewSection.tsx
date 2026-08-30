import { useT, type MessageKey } from "../../i18n/index.js";
import { RadioRow } from "../RadioRow.js";
import { useMachineSessionView } from "../useMachineSessionView.js";
import type { MachineSessionSort, MachineSessionWindow } from "../../store/machineSessionView.js";

/** The sort's two answers, and the horizon's three. Order is display order. */
const SORT_LABELS: Record<MachineSessionSort, MessageKey> = {
  activity: "session.chatList.sortActivity",
  created: "session.chatList.sortCreated",
};

const WINDOW_LABELS: Record<MachineSessionWindow, MessageKey> = {
  "7d": "session.chatList.window7d",
  "1m": "session.chatList.window1m",
  all: "session.chatList.windowAll",
};

/**
 * How this machine's chat list is ordered and how far back it reaches.
 *
 * # Why a settings page has a section about the sidebar
 *
 * These two controls have moved three times: a pair of `Select`s on a second line under the machine
 * name, then a `...` menu on the row, then a right-click menu when the `...` was spent on the `+`.
 * The `...` came back for touch and assistive technology (#529) and has now gone again (design
 * 2026-08-30), which puts the question back: a right-click menu is unreachable on a touch device,
 * so if the menu were the only home these would be mouse-and-keyboard-only settings.
 *
 * They are here instead, and the menu keeps them as an accelerator. Nothing about this machine is
 * reachable by one input method and not another, which is the whole of what the `...` was protecting
 * and is protected now by the machine's name being a link to this page.
 *
 * # Always rendered, even with nothing to sort
 *
 * `MachineRowMenu` hides both groups on a machine with no sessions, because a dropdown of radio
 * items over an empty list is a menu of dead controls. That argument does not carry to a settings
 * page: a rail entry that appears and disappears with the session count is a worse surprise than two
 * controls that currently order nothing, and the setting is real either way -- it applies the moment
 * the first session lands.
 *
 * # Not gated on `useMachineWritable`, unlike every other section here
 *
 * Local folders, Providers and Permissions all lock themselves when the relay says you may only read
 * this machine, because each of them writes to it. These two write **nothing to the machine**: the
 * order and horizon are this client's own view of its own sidebar, stored in the local settings
 * document beside `collapsedMachines`. Locking them would tell somebody watching a colleague's box
 * that they may not sort their own list, which is not a permission anybody granted or withheld.
 *
 * `RadioRow` rather than plain buttons, for the reason it exists: `role="radio"` promises one Tab
 * stop and arrow-key movement, and a row of ordinary buttons delivers neither.
 */
export function ViewSection({ machineId, machineName }: { machineId: string; machineName: string }) {
  const t = useT();
  const { sort, window, setSort, setWindow } = useMachineSessionView(machineId);

  return (
    <div className="grid gap-4">
      <Group
        label={t("session.chatList.sortByLabel")}
        aria={t("session.chatList.sortByAria", { machine: machineName })}
        options={SORT_LABELS}
        value={sort}
        onSelect={(next) => setSort(next as MachineSessionSort)}
      />
      <Group
        label={t("session.chatList.showLabel")}
        aria={t("session.chatList.displayAria", { machine: machineName })}
        options={WINDOW_LABELS}
        value={window}
        onSelect={(next) => setWindow(next as MachineSessionWindow)}
      />
    </div>
  );
}

/**
 * One labelled radio row.
 *
 * The visible heading and the group's accessible name are deliberately different strings: the
 * heading is "Sort by", which is all a reader looking at the page needs, and the `aria-label` names
 * the machine, which a reader who arrived at the group by keyboard does. Those are the same two
 * strings the menu uses, reused rather than reworded so the two surfaces cannot drift.
 */
function Group({
  label,
  aria,
  options,
  value,
  onSelect,
}: {
  label: string;
  aria: string;
  options: Record<string, MessageKey>;
  value: string;
  onSelect: (next: string) => void;
}) {
  const t = useT();
  return (
    <div className="grid gap-1">
      <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
      <RadioRow
        label={aria}
        onSelect={onSelect}
        options={Object.entries(options).map(([id, key]) => ({
          id,
          label: t(key),
          selected: id === value,
          className: optionClass(id === value),
        }))}
      />
    </div>
  );
}

/** `SpawnModeChoice`'s two states, so the app's radio rows look like one control. */
function optionClass(selected: boolean): string {
  return selected
    ? "h-control rounded-md bg-primary/10 px-2 text-xs font-medium text-foreground"
    : "h-control rounded-md bg-accent px-2 text-xs text-muted-foreground hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)] hover:text-accent-foreground";
}
