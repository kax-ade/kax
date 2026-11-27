/**
 * The two extension points on a tool row, for features that add to a call without owning the row.
 *
 * The row itself — header line, expand/collapse, the card, wrapping, grouping — belongs to
 * `ToolCall.tsx` and `ToolRun.tsx`. Anything else that wants to draw *on* a call plugs in here
 * instead of editing those files. The first client is the diff work: an inline diff inside an
 * expanded edit call, and an "open diff in the right panel" button on its header.
 *
 * # The two slots
 *
 * - **`Body`** — drawn inside the expanded card, **between the command/input block and the output**.
 *   Rendered only while the row is open, so an extension costs nothing on a closed row. Set
 *   `replacesInput` when the body is a better view of the same payload (an inline diff *is* the
 *   `Edit` input, shown properly), and the raw input block is then left out.
 * - **`HeaderActions`** — drawn on the header line, right of the toggle, **outside** the toggle
 *   button (a button inside a button is invalid HTML and unreachable by keyboard). Always rendered,
 *   collapsed or open, so keep it small: one or two `h-3.5` icon buttons with visually hidden text,
 *   `HIT_TARGET_24` and `FOCUS_RING`. Clicks inside it do not toggle the row.
 *
 * # Registering one
 *
 * Add the extension to {@link DEFAULT_TOOL_ROW_EXTENSIONS}. Tests and scenarios can override the list
 * with {@link ToolRowExtensionsProvider}. `matches` is called on every render of every call, so it
 * must be cheap and pure; it decides from the {@link ToolCallView} alone.
 *
 * Documented for humans in `docs/design-system.md` under "Tool rows".
 */
import { createContext, useContext, type ComponentType, type ReactNode } from "react";

import { TOOL_ROW_IMAGES } from "../chatImages/toolRowImages.js";
import type { CadreAttachment } from "./convert.js";
import { TOOL_ROW_DIFF, TOOL_ROW_WRITE_DIFF } from "../diff/toolRowDiff.js";
import { TOOL_ROW_COMMAND_PREVIEW } from "../diff/CommandPreview.js";
import type { ToolKind } from "./tool-kind.js";
import { SUBAGENT_TOOL_ROW } from "./SubagentOpenAction.js";
import type { CommandDetails } from "../../diff/reviewTarget.js";

/** Everything an extension may read about one call. Untrusted model output throughout: render as text. */
export interface ToolCallView {
  /** The call's id, when the part carried one. Stable for the life of the call. */
  toolCallId?: string;
  /** The vendor's tool name, verbatim: `Edit`, `apply_patch`, `exec_command`, `mcp__github__search`. */
  toolName: string;
  kind: ToolKind;
  /** The parsed input: an object, a string (`apply_patch`'s body), or `undefined`. */
  input: unknown;
  /** Original structured result, including vendor diff metadata. */
  result?: unknown;
  /** The wrapper completed, but this operation has no individual result or verdict. */
  sharedOutput?: boolean;
  /** The file the call names, unclipped, when it names one. */
  filePath?: string;
  /** The output as drawn, with vendor bookkeeping stripped. Empty while running. */
  output: string;
  running: boolean;
  failed: boolean;
  exitCode?: number;
  commandPreview?: CommandDetails;
  /** Media an archive carried beside the result: a screenshot, a generated picture. */
  attachments?: readonly CadreAttachment[];
}

export interface ToolRowExtension {
  /** A stable name, used as the React key. */
  id: string;
  /** Whether this extension applies to the call. Cheap and pure. */
  matches: (call: ToolCallView) => boolean;
  /** Extra content inside the expanded card. See the file note. */
  Body?: ComponentType<{ call: ToolCallView }>;
  /** Leave out the raw input block when {@link Body} renders. */
  replacesInput?: boolean;
  /** Controls on the header line, outside the toggle. See the file note. */
  HeaderActions?: ComponentType<{ call: ToolCallView }>;
}

/**
 * The extensions the app ships. Chat images (#1026) draws a call's own images in its open card; the
 * diff work (#1028) draws an edit call's inline diff in place of its raw input, and an "Open diff"
 * button on its header; a delegation's header gets the subagent "Open" (#1035).
 */
export const DEFAULT_TOOL_ROW_EXTENSIONS: readonly ToolRowExtension[] = [TOOL_ROW_DIFF, TOOL_ROW_WRITE_DIFF, TOOL_ROW_COMMAND_PREVIEW, TOOL_ROW_IMAGES, SUBAGENT_TOOL_ROW];

const ToolRowExtensionsContext = createContext<readonly ToolRowExtension[]>(DEFAULT_TOOL_ROW_EXTENSIONS);

/** Override the registered extensions for a subtree — for tests and scenarios. */
export function ToolRowExtensionsProvider({
  extensions,
  children,
}: {
  extensions: readonly ToolRowExtension[];
  children: ReactNode;
}) {
  return <ToolRowExtensionsContext.Provider value={extensions}>{children}</ToolRowExtensionsContext.Provider>;
}

/** The extensions that apply to one call, in registration order. */
export function useToolRowExtensions(call: ToolCallView): readonly ToolRowExtension[] {
  const all = useContext(ToolRowExtensionsContext);
  return all.length === 0 ? all : all.filter((extension) => extension.matches(call));
}
