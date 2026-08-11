import { useRef, type ReactNode } from "react";

/**
 * One horizontal radio group, with the keyboard behaviour `role="radio"` promises.
 *
 * ## Why this exists
 *
 * Two surfaces in this app render a row of mutually exclusive choices as buttons carrying
 * `role="radio"` inside a `role="radiogroup"`: the terminal-size presets (§7.3) and the spawn-time
 * interface choice (§7.1). Both were built as plain buttons, and a review caught what that costs: the
 * roles **promise** a composite widget - one Tab stop for the group, arrow keys to move within it - and
 * a row of ordinary buttons delivers neither. Every option was its own Tab stop and the arrow keys did
 * nothing, so the accessible semantics described a control that did not exist.
 *
 * Fixing it in one place rather than twice is deliberate: the two groups sit in the *same dialog* when a
 * terminal session is being spawned, and two radiogroups a Tab apart behaving differently is worse than
 * either behaving badly on its own.
 *
 * ## What it implements
 *
 * - **Roving tabindex.** Exactly one option is tabbable - the selected one, or the first enabled option
 *   when the selection is disabled or absent. So the group is one stop in the Tab order, and Tab leaves
 *   it rather than walking it.
 * - **Arrow keys** move the selection, `Home`/`End` jump to the ends, and both **skip disabled options**
 *   and **wrap**. Selection follows focus, which is the expected behaviour for a radio group whose
 *   choices are free to make (nothing here submits or restarts anything - see the callers).
 * - `aria-checked` on every option and `aria-label` on the group, unchanged from what the two callers
 *   already set.
 *
 * A disabled option stays rendered and stays announced: both callers use one to say that a choice is not
 * available *and why*, which is the whole point of not simply hiding it. It is skipped by the arrow keys
 * because it cannot be chosen, and `describedBy` is how the explanation reaches a reader who lands on it.
 */
export interface RadioRowOption {
  /** Stable identity for the option, used as the React key and returned by {@link RadioRow.onSelect}. */
  id: string;
  label: ReactNode;
  selected: boolean;
  disabled?: boolean;
  /** Id of the element explaining this option - an unavailable choice must be able to say why. */
  describedBy?: string;
  /** Class for the rendered button, so each caller keeps its own visual language. */
  className: string;
}

export function RadioRow({
  label,
  options,
  onSelect,
  className = "flex flex-wrap gap-1",
}: {
  /** The group's accessible name. */
  label: string;
  options: readonly RadioRowOption[];
  onSelect: (id: string) => void;
  className?: string;
}) {
  /**
   * The rendered buttons by option id, so moving focus needs no selector.
   *
   * A `querySelector` on a `[data-radio-id="..."]` attribute was the first attempt and it needed
   * `CSS.escape`, which **jsdom does not provide** - so every keyboard test died in an unhandled
   * `requestAnimationFrame` callback rather than failing an assertion. Holding the nodes directly is both
   * safer (no id is ever interpreted as a selector) and simpler.
   */
  const nodes = useRef(new Map<string, HTMLButtonElement>());
  const enabled = options.filter((option) => !option.disabled);
  /**
   * The single tabbable option.
   *
   * The selected one when it can hold focus, else the first enabled one - never none, because a group
   * with no tab stop is a group the keyboard cannot reach at all, and never more than one, because that
   * is the difference between a composite widget and a row of buttons.
   */
  const tabbableId = (options.find((option) => option.selected && !option.disabled) ?? enabled[0])?.id;

  function move(fromId: string, delta: number): void {
    if (enabled.length === 0) return;
    const index = enabled.findIndex((option) => option.id === fromId);
    // Wraps, so the ends of the row are not dead. `+ enabled.length` keeps the modulo positive for -1.
    const next = enabled[(((index < 0 ? 0 : index) + delta) % enabled.length + enabled.length) % enabled.length]!;
    onSelect(next.id);
    focus(next.id);
  }

  function focus(id: string): void {
    // Synchronous: React has already applied the click/key handler's state update by the time the browser
    // would run a frame callback, and deferring it made the whole thing depend on a `requestAnimationFrame`
    // whose rejection nothing could catch. `tabIndex` for the next render is derived from `selected`, which
    // this same event already set, so focusing now cannot land on a node about to become untabbable.
    nodes.current.get(id)?.focus();
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, id: string): void {
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        event.preventDefault();
        move(id, 1);
        return;
      case "ArrowLeft":
      case "ArrowUp":
        event.preventDefault();
        move(id, -1);
        return;
      case "Home":
        if (enabled[0]) {
          event.preventDefault();
          onSelect(enabled[0].id);
          focus(enabled[0].id);
        }
        return;
      case "End":
        if (enabled.at(-1)) {
          event.preventDefault();
          onSelect(enabled.at(-1)!.id);
          focus(enabled.at(-1)!.id);
        }
        return;
      default:
    }
  }

  return (
    <div role="radiogroup" aria-label={label} className={className}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          role="radio"
          ref={(node) => {
            if (node) nodes.current.set(option.id, node);
            else nodes.current.delete(option.id);
          }}
          aria-checked={option.selected}
          aria-describedby={option.describedBy}
          disabled={option.disabled}
          tabIndex={option.id === tabbableId ? 0 : -1}
          className={option.className}
          onClick={() => onSelect(option.id)}
          onKeyDown={(event) => onKeyDown(event, option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
