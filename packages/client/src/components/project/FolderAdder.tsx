import { useState } from "react";
import { useT } from "../../i18n/index.js";
import { PathPicker } from "../PathPicker.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";

/**
 * A folder to add, by typing it or browsing for it: the one input both project panels use.
 *
 * Controlled, because the create panel needs the half-typed path too -- `Create` with a path still in
 * the field and nothing in the list is the single-folder flow the old dialog had, and it must not
 * stop working because the field became a "stage another folder" control.
 *
 * Enter and the button both hand the typed path to `onAdd`. Browse hands over whatever the picker
 * chose, straight away: the picker's own `Select` is already the confirmation, and making somebody
 * press Add a second time for a folder they have just chosen is a step that says nothing new.
 *
 * The picker is `PathPicker` (D8: never a native dialog) and is unmounted the moment `machineId` is
 * not one the caller can still reach -- `disabled` -- for the reason `NewLocalProjectDialog` gave: it
 * outlives the click that opened it, and what it returns leads to a write.
 */
export function FolderAdder({
  machineId,
  machineName,
  path,
  onPathChange,
  onAdd,
  disabled = false,
  inputId,
  addLabel,
}: {
  machineId: string | undefined;
  machineName: string | undefined;
  path: string;
  onPathChange: (path: string) => void;
  onAdd: (path: string) => void;
  disabled?: boolean;
  inputId: string;
  /** The add button's text; the panels word it for what an add does there. */
  addLabel: string;
}) {
  const t = useT();
  const [browseOpen, setBrowseOpen] = useState(false);
  const blocked = disabled || machineId === undefined;
  const add = () => {
    const trimmed = path.trim();
    if (blocked || !trimmed) return;
    onAdd(trimmed);
  };

  return (
    <>
      <div className="flex items-center gap-2">
        <Input
          id={inputId}
          aria-label={t("project.panel.pathAria")}
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 flex-1 font-mono md:text-xs"
          // Not a key: a path shape, not a sentence, and it reads the same in every language.
          placeholder="/absolute/path"
          value={path}
          disabled={disabled}
          onChange={(event) => onPathChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            // Enter stages the folder; it never submits the surrounding form. A panel with several
            // folders is not finished when one of them has been typed.
            event.preventDefault();
            add();
          }}
        />
        <Button type="button" variant="outline" size="sm" disabled={blocked} onClick={() => setBrowseOpen(true)}>
          {t("project.panel.browseCta")}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={blocked || !path.trim()} onClick={add}>
          {addLabel}
        </Button>
      </div>
      {browseOpen && !blocked && machineId !== undefined ? (
        <PathPicker
          machineId={machineId}
          {...(machineName === undefined ? {} : { machineName })}
          select="directory"
          {...(path.trim() ? { initialPath: path.trim() } : {})}
          onSelect={(chosen) => {
            setBrowseOpen(false);
            onAdd(chosen);
          }}
          onCancel={() => setBrowseOpen(false)}
        />
      ) : null}
    </>
  );
}
