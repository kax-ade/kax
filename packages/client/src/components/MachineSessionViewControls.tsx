import { ArrowDownWideNarrow, CalendarRange } from "lucide-react";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select.js";
import { useMachineSessionView } from "./useMachineSessionView.js";
import type { MachineSessionSort, MachineSessionWindow } from "../store/machineSessionView.js";

/**
 * Smaller than `DraftControls`'s trigger, which is already the compact one.
 *
 * That row is the composer's, under a text field, at `h-7 text-xs`. This one sits on a machine's
 * header line beside a 10px uppercase name and a permission glyph, and at `h-7` the two menus read
 * as the loudest thing in the sidebar -- which inverts what the line is for. Same neutral chrome,
 * one step down in every dimension.
 */
const TRIGGER = cn(
  "h-6 w-auto gap-1 rounded-full px-2 text-[11px] font-normal normal-case shadow-none",
  "border-transparent bg-transparent hover:bg-accent data-[state=open]:bg-accent",
);

/**
 * The two menus on a machine's second line: how its sessions are ordered, and how far back they go.
 *
 * Here rather than in `MachineSection` so the header component stays what its own note claims --
 * a row whose every variable part is its own module -- and so this one can be rendered in a test
 * without a machine group to build around it.
 *
 * No label text beside either trigger. The line is already indented under a truncating machine name
 * in a 280px column, and the chosen value ("Last 7 days") says what the control is; a "Display:"
 * prefix would spend a third of the width restating it. The label is on `aria-label` instead, where
 * a screen reader gets the full sentence and the layout pays nothing.
 */
export function MachineSessionViewControls({
  machineId,
  machineName,
}: {
  machineId: string;
  /** For the two `aria-label`s, which name the machine because the sidebar draws several of these. */
  machineName: string;
}) {
  const t = useT();
  const { sort, window, setSort, setWindow } = useMachineSessionView(machineId);

  return (
    <div className="flex min-w-0 items-center gap-0.5">
      <Select value={sort} onValueChange={(next) => setSort(next as MachineSessionSort)}>
        <SelectTrigger
          aria-label={t("session.chatList.sortByAria", { machine: machineName })}
          className={TRIGGER}
        >
          <ArrowDownWideNarrow className="mr-0.5 h-3 w-3 shrink-0 opacity-70" aria-hidden />
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="activity">{t("session.chatList.sortActivity")}</SelectItem>
          <SelectItem value="created">{t("session.chatList.sortCreated")}</SelectItem>
        </SelectContent>
      </Select>

      <Select value={window} onValueChange={(next) => setWindow(next as MachineSessionWindow)}>
        <SelectTrigger
          aria-label={t("session.chatList.displayAria", { machine: machineName })}
          className={TRIGGER}
        >
          <CalendarRange className="mr-0.5 h-3 w-3 shrink-0 opacity-70" aria-hidden />
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="7d">{t("session.chatList.window7d")}</SelectItem>
          <SelectItem value="1m">{t("session.chatList.window1m")}</SelectItem>
          <SelectItem value="all">{t("session.chatList.windowAll")}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}
