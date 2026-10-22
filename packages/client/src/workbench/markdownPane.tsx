/**
 * The `.md` editor tab: three view modes, and the scroll sync that makes two of them a pair.
 *
 * ## Why not VS Code's markdown preview
 *
 * `@codingame/monaco-vscode-markdown-language-features-default-extension` exists and would give
 * the real thing - but VS Code's preview is a **webview**, and no `@codingame` package implements
 * one (design spec §2). This pane renders on the same `MarkdownContent` the chat transcript uses,
 * which sidesteps the extension host and buys a property worth having on its own: a fenced block
 * looks identical in a transcript and in a file.
 *
 * ## The three modes
 *
 * | Mode | Composition |
 * |---|---|
 * | Source | the real text editor alone |
 * | Preview | this pane alone |
 * | Side by side | the real text editor in one group, this pane in the next |
 *
 * Side-by-side is **two editor groups holding the real text editor**, as VS Code does. Nothing here
 * reimplements editing: dirty state, undo, find, save and tab restore all stay on VS Code's
 * machinery, and the preview is a second tab beside it rather than a control inside it.
 *
 * ## Mode is derived from the tabs, not stored
 *
 * The obvious design - remember a mode per document and reapply it - has a failure that is hard to
 * see and impossible to undo: a stored mode can disagree with what is actually open, and on restore
 * it *reopens* the half the user deliberately closed. So there is no stored mode. The mode of a
 * pair is read off the workbench: a preview with a text editor for the same resource in another
 * group is `sideBySide`, a preview alone is `preview`, a text editor alone is `source`. Restore
 * therefore **adopts** whatever the workbench recreated and can never create a tab restore did not.
 *
 * ## A URI does not identify an editor
 *
 * The same model can be open in two groups, or inside a diff editor, and a restored-but-inactive
 * input has no instantiated `ICodeEditor` at all. So sync binds a **pair**: this pane instance (which
 * belongs to exactly one group) and one source `EditorInput` in one specific `IEditorGroup`, whose
 * control is read from *that group's* `activeEditorPane`. `IEditorService.activeTextEditorControl`
 * is never consulted - it moves to the preview the moment the preview takes focus, which is the
 * common case for a pane the user just clicked in.
 *
 * A source half that is open but not active in its group yields no control, and sync stays dormant
 * until it does - `refreshPairs` runs on every group change, so it attaches by itself.
 *
 * ## Content comes from the text model, not from disk
 *
 * `ITextModelService.createModelReference` resolves the same model the text editor edits, so an
 * unsaved edit shows in the preview and a file changed underneath the app repaints. Reading through
 * `IFileService` instead would show stale bytes in exactly the workflow side-by-side exists for.
 */

import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { MarkdownContent } from "../components/markdown/Markdown.js";
import { FOCUS_RING_ALWAYS } from "../components/ui/focus.js";
import type { MarkdownImageLoader } from "../components/markdown/images.js";
import { collectCodeLines, lineAtOffset, previewGeometry } from "../components/markdown/scrollSync.js";
import {
  createMarkdownScrollSync,
  whenImagesSettled,
  type EditorSide,
  type MarkdownScrollSync,
  type SyncSettings,
} from "../components/markdown/syncDriver.js";
import { lineAtScrollTop, scrollTopForLine, type LineTops } from "./editorLines.js";
import { isWorkbenchStarted } from "./host.js";
import { isEditorLayoutEnforced, onEditorLayoutEnforcedChange } from "./layoutPolicy.js";
import { addPortal, type PortalHandle } from "./portals.js";
import { reportWorkbenchProblem } from "./problems.js";
import { fileTabDescription, fileTabTitle } from "./tabDescription.js";
import { fromUriPath } from "./fsProvider.js";
import { useT, type MessageKey } from "../i18n/index.js";

/** Stable across releases: it is persisted inside the editor-part layout. */
export const MARKDOWN_EDITOR_TYPE_ID = "cadre.markdownPreview";

/** `DEFAULT_EDITOR_ASSOCIATION.id` - the resolver's name for "the plain text editor". */
const TEXT_EDITOR_ID = "default";

/**
 * The commands the view modes are reachable by, and the reason there are three of them.
 *
 * The labelled switch lives *inside the preview pane*, so it does not exist in Source mode - there
 * is no pane to hold it. A single toggle command was the whole of the fallback, and a toggle has
 * two positions: from Source it could reach Preview and **nothing could reach side by side**. So
 * the fallback is one command per mode, named after VS Code's own (`markdown.showSource`,
 * `markdown.showPreview`, `markdown.showPreviewToSide`) so a user who knows one product can guess
 * the other, and surfaced the two ways VS Code surfaces them: editor-title actions and the Command
 * Palette. A command registered with `CommandsRegistry.registerCommand` alone is invisible in the
 * palette - it has to be contributed to `MenuId.CommandPalette` as well.
 */
export const MARKDOWN_SHOW_SOURCE_COMMAND = "cadre.markdown.showSource";
export const MARKDOWN_SHOW_PREVIEW_COMMAND = "cadre.markdown.showPreview";
export const MARKDOWN_SHOW_PREVIEW_TO_SIDE_COMMAND = "cadre.markdown.showPreviewToSide";
/** Takes a {@link MarkdownViewMode}. The parameterised form the three above are written on. */
export const MARKDOWN_SET_MODE_COMMAND = "cadre.markdown.setViewMode";

/**
 * Context key mirroring {@link canOpenMarkdownToTheSide} so the title-bar action can be gated on it.
 *
 * A `when` clause can only read context keys, and the answer lives in a module (`layoutPolicy.ts`),
 * so the flag has to be published into the context service. Named for what it *permits*, not for
 * the mode that withholds it - the pane has no business knowing buddy mode by name.
 */
export const MARKDOWN_SIDE_AVAILABLE_KEY = "cadreMarkdownSideBySideAvailable";

/** `SIDE_GROUP` from `vs/workbench/services/editor/common/editorService`: open beside the active group. */
const SIDE_GROUP = -2;

/**
 * Basename-only, which is what `globMatchesResource` compares against for a pattern with no `/`.
 * Scheme-agnostic on purpose; `canSupportResource` below is what actually confines it.
 */
const MARKDOWN_GLOB = "*.md";

/** Schemes a preview may be opened for. `untitled` is excluded: a new buffer is for typing into. */
const PREVIEWABLE_SCHEMES = new Set(["cadre", "file", "vscode-remote"]);

/** Pure, and exported, so the routing rule is testable without a workbench. */
export function canPreviewMarkdown(resource: { scheme: string; path: string }): boolean {
  if (!PREVIEWABLE_SCHEMES.has(resource.scheme)) return false;
  return resource.path.toLowerCase().endsWith(".md");
}

export function markdownFileName(resource: { path: string }): string {
  const segments = resource.path.split("/");
  return segments[segments.length - 1] || resource.path;
}

/** The three compositions of §3. */
export type MarkdownViewMode = "source" | "preview" | "sideBySide";

/**
 * What mode the tabs on screen *are*. See the header on why this is derived rather than stored.
 *
 * Exported and pure so the rule is testable without a workbench, which matters because it is the
 * rule a restore has to agree with.
 */
export function deriveViewMode(halves: { preview: boolean; source: boolean }): MarkdownViewMode {
  if (halves.preview && halves.source) return "sideBySide";
  return halves.preview ? "preview" : "source";
}

/**
 * Keys rather than labels: this is module scope, so a resolved string would be fixed at import and
 * the mode switch would keep the launch language for the life of the process.
 */
export const MARKDOWN_MODE_LABEL_KEYS = {
  source: "workbench.markdownPane.modeSource",
  preview: "workbench.markdownPane.modePreview",
  sideBySide: "workbench.markdownPane.modeSideBySide",
} as const satisfies Readonly<Record<MarkdownViewMode, MessageKey>>;

/**
 * Why Side by side can be missing, said in the words the reader needs.
 *
 * Not a failure - the mode is unreachable *by design* while a layout mode owns the groups (see
 * `layoutPolicy.ts`) - but it is reported through the same surface as one, because the Command
 * Palette entries deliberately carry no `when` clause and a command a user has just chosen must
 * answer for itself. The alternative is what this replaced: a column that appeared, was moved
 * back by the enforcement loop and left the pair as two stacked tabs, with the pane still
 * claiming `sideBySide`.
 */
export const MARKDOWN_SIDE_BY_SIDE_UNAVAILABLE = "Side by side needs a column the buddy layout does not have";

/**
 * The detail line under it.
 *
 * It used to name the setting, because that used to be the whole of the fix; the setting
 * is gone - workbench mode is withdrawn from the GUI - so there is no fix to name and
 * pretending otherwise would send the reader looking for a section that is not there.
 * What is left is the reason, plus the thing that does still work: the preview opens as
 * a tab of its own.
 */
export const MARKDOWN_SIDE_BY_SIDE_HINT =
  "The buddy layout keeps a chat and its files in two columns and moves anything else back, "
  + "so a preview cannot sit beside its source. Use Open Preview to render it in place.";

/** The one condition Side by side is offered under, and the one it acts under. */
export function canOpenMarkdownToTheSide(): boolean {
  return !isEditorLayoutEnforced();
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** VS Code's own setting ids, so the two products stay guessable from each other. */
export const SYNC_SETTING_KEYS = {
  previewFollowsEditor: "markdown.preview.scrollPreviewWithEditor",
  editorFollowsPreview: "markdown.preview.scrollEditorWithPreview",
} as const;

let syncSettings: SyncSettings = { previewFollowsEditor: true, editorFollowsPreview: true };

/** Read live by every pair, so flipping a setting takes effect without reopening anything. */
function currentSyncSettings(): SyncSettings {
  return syncSettings;
}

// ---------------------------------------------------------------------------
// The React body
// ---------------------------------------------------------------------------

interface ModeButtonProps {
  mode: MarkdownViewMode;
  current: MarkdownViewMode;
  onSelect: (mode: MarkdownViewMode) => void;
}

function ModeButton({ mode, current, onSelect }: ModeButtonProps) {
  const t = useT();
  const active = mode === current;
  return (
    <button
      type="button"
      // `data-markdown-show-source` is the Source button's *second* hook and is kept deliberately:
      // it is what the workbench e2e and the screenshot scenarios already drive, and renaming it
      // would turn a UI change into a test rewrite for no gain.
      {...(mode === "source" ? { "data-markdown-show-source": "" } : {})}
      data-markdown-mode-button={mode}
      aria-current={active ? "true" : undefined}
      aria-pressed={active}
      onClick={() => onSelect(mode)}
      className={
        active
          // A segmented control by fill: the selected mode takes the opaque `bg-muted` step and the
          // rest sit on the translucent `bg-accent` wash, which is a wider gap than the ring plus
          // `bg-background` gave (that pair was the same colour as the pane behind it, so the ring
          // was the only thing saying "button").
          // The ring on both arms: selecting a mode used to take its focus indicator away with it.
          ? `rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-foreground ${FOCUS_RING_ALWAYS}`
          // `FOCUS_RING_ALWAYS`, not `focus:ring-2 focus:ring-ring`: Tailwind's ring is a
          // box-shadow, so it does not survive forced-colors mode, and `--ring` unmeasured is the
          // defect `theme/contrast.ts` exists to prevent. Plain `:focus` because the palette
          // switch is clicked, and a click on a `<button>` does not always set `:focus-visible`.
          : `rounded-md bg-accent px-2 py-0.5 text-xs font-medium text-muted-foreground hover:text-foreground ${FOCUS_RING_ALWAYS}`
      }
    >
      {t(MARKDOWN_MODE_LABEL_KEYS[mode])}
    </button>
  );
}

/**
 * The rendered document, with the mode switch above it.
 *
 * The switch is inside the pane **as well as** in the editor title bar, because it has to carry
 * *labels*: "this file is being shown rendered, there is a source view, and you can have both" is
 * exactly what a reader who has never seen this feature needs told, once, and an icon-only toolbar
 * button cannot say it.
 *
 * It cannot be the *only* place, though, and that was the bug: this pane does not exist in Source
 * mode, so a switch that lives only here leaves Source with no way out. The title-bar actions and
 * the Command Palette entries registered below are what make every mode reachable from every mode;
 * see {@link MARKDOWN_SHOW_SOURCE_COMMAND}.
 *
 * `sideBySideAvailable` is the exception to "every mode reachable from every mode", and the reason
 * is not this pane's: a layout mode that arranges the groups itself has no column to give (see
 * {@link MARKDOWN_SIDE_BY_SIDE_UNAVAILABLE}). Two buttons then, not three greyed ones - a disabled
 * control invites the reader to work out how to enable it, and since the layout mode was withdrawn
 * from the GUI there is no longer any answer to find.
 */
export function MarkdownDocument({
  name,
  text,
  mode,
  onSetMode,
  baseUri,
  loadImage,
  sideBySideAvailable = true,
}: {
  name: string;
  text: string;
  mode: MarkdownViewMode;
  onSetMode: (mode: MarkdownViewMode) => void;
  baseUri?: string;
  loadImage?: MarkdownImageLoader;
  /** False while a layout mode owns the groups. Defaults to true - the workbench layout. */
  sideBySideAvailable?: boolean;
}) {
  const t = useT();
  return (
    <div
      className="flex h-full w-full flex-col bg-background text-foreground"
      data-markdown-pane=""
      data-markdown-mode={mode}
    >
      <div className="flex shrink-0 items-center justify-between gap-3 px-3 py-1.5">
        <span className="truncate font-mono text-xs text-muted-foreground">{name}</span>
        <div className="flex items-center gap-1" role="group" aria-label={t("workbench.markdownPane.groupAria")}>
          <ModeButton mode="source" current={mode} onSelect={onSetMode} />
          <ModeButton mode="preview" current={mode} onSelect={onSetMode} />
          {/* Still rendered when the pair is *already* side by side, whatever the layout says: the
              mode is derived from the tabs, so a pair that got there before the user switched
              layout mode would otherwise lose the only labelled control that says where it is. */}
          {sideBySideAvailable || mode === "sideBySide" ? (
            <ModeButton mode="sideBySide" current={mode} onSelect={onSetMode} />
          ) : null}
        </div>
      </div>
      {/* The scroll container the sync drives, named so the pane can find it without a ref
          crossing the portal boundary. */}
      <div data-markdown-scroll="" className="scrollbar-monaco min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <MarkdownContent
          variant="document"
          text={text}
          baseUri={baseUri}
          loadImage={loadImage}
          className="mx-auto max-w-[90ch] text-sm leading-relaxed"
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

interface Disposable {
  dispose(): void;
}

/** What we need of an `IEditorGroup`, structurally, so nothing here forces an eager VS Code import. */
interface GroupLike {
  readonly editors: readonly EditorInputLike[];
  readonly activeEditorPane?: { getControl?(): unknown } | null;
  onDidModelChange(listener: () => void): Disposable;
  onDidActiveEditorChange(listener: () => void): Disposable;
  closeEditor(editor: unknown): Promise<void>;
  focus(): void;
}

interface EditorInputLike {
  readonly typeId?: string;
  readonly resource?: URI;
}

/** What we need of an `ICodeEditor`. */
interface CodeEditorLike {
  getModel(): { uri?: URI; getLineCount(): number } | null;
  getTopForLineNumber(line: number, includeViewZones?: boolean): number;
  getContentHeight(): number;
  getScrollTop(): number;
  getScrollHeight(): number;
  setScrollTop(top: number): void;
  getLayoutInfo(): { height: number };
  getDomNode(): HTMLElement | null;
  onDidScrollChange(listener: (event: { scrollTopChanged: boolean }) => void): Disposable;
}

interface PaneEntry {
  portal: PortalHandle;
  host: HTMLElement;
  input?: EditorInputLike;
  resource?: URI;
  group?: GroupLike;
  /**
   * The source half this pane is paired with, as `refreshPairs` decided it.
   *
   * Recorded rather than re-derived on demand, because "which editor is *this* preview's other
   * half" is the whole difference between a mode that is per-pair and one that is per-URI - and a
   * second lookup from a button handler would be free to answer differently.
   */
  source?: { input: EditorInputLike; group: GroupLike };
  mode: MarkdownViewMode;
  modelRef?: Disposable;
  contentListener?: Disposable;
  sync?: MarkdownScrollSync;
  boundEditor?: CodeEditorLike;
  repaint: () => void;
  /** {@link createRepaintCoalescer} over `repaint`, installed with the content listener. */
  coalescedRepaint?: RepaintCoalescer;
  /** Delegated `dblclick`, installed once per pane. */
  revealListener?: () => void;
}

const panes = new Map<object, PaneEntry>();

/**
 * How long edits are allowed to collect before the preview is repainted.
 *
 * A repaint is a full remark parse plus a React reconcile of the whole document, and it is *not*
 * cheap at the sizes this pane is asked to show: this repository's own `DESIGN.md` is 52 KB, where
 * one repaint costs about as much as six frames. Running one per `onDidChangeContent` - which is
 * per keystroke - is what made typing in a large markdown file feel like typing through treacle.
 */
export const MARKDOWN_REPAINT_MS = 100;

export interface RepaintCoalescer {
  /** Ask for a repaint. Repeated calls inside one window collapse into the single pending one. */
  schedule(): void;
  /** Drop a pending repaint, e.g. because the pane is being retargeted or torn down. */
  cancel(): void;
}

/**
 * At most one repaint per {@link MARKDOWN_REPAINT_MS}, on the trailing edge.
 *
 * Deliberately **not** a resetting debounce: a reset one paints nothing at all while somebody is
 * typing steadily, which is the case a live preview exists for. Not scheduling when a repaint is
 * already pending gives the same collapse of a burst while still refreshing every window.
 */
export function createRepaintCoalescer(run: () => void, delayMs = MARKDOWN_REPAINT_MS): RepaintCoalescer {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    schedule() {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        run();
      }, delayMs);
    },
    cancel() {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

/** Test/inspection seam: how many markdown preview panes are mounted. */
export function mountedMarkdownPanes(): number {
  return panes.size;
}

/** Test/inspection seam: the mode each mounted preview pane believes it is in. */
export function mountedMarkdownModes(): MarkdownViewMode[] {
  return [...panes.values()].map((entry) => entry.mode);
}

let registration: Promise<Disposable> | undefined;

const INERT: Disposable = { dispose() {} };

/** What we need of a resolved text model, without naming VS Code's own interfaces. */
interface TextModelReference {
  object: { textEditorModel: { getValue(): string; onDidChangeContent(listener: () => void): Disposable } };
  dispose(): void;
}

/**
 * Bytes for a local image the document points at, read through VS Code's own file service - which
 * routes to the `cadre://` provider, which routes to the daemon, which is where containment lives.
 *
 * A module constant rather than a per-render closure: `MarkdownContent` memoises its document
 * context on `(baseUri, loadImage)`, so a fresh function identity per render would remount every
 * image in the document on every keystroke.
 */
const loadDocumentImage: MarkdownImageLoader = async (uri) => {
  const { getService, IFileService } = await import("@codingame/monaco-vscode-api");
  const fileService = await getService(IFileService);
  const content = await fileService.readFile(URI.parse(uri));
  return content.value.buffer;
};

/**
 * The four services this pane needs, none of them at registration time.
 *
 * A function rather than a hand-written interface so the services keep their real types: naming
 * them structurally would mean this file no longer typechecks against the API it calls. The
 * dynamic `import()` inside is what keeps that free - `typeof import(...)` in a type position
 * would drag VS Code's CSS into every jsdom test that reaches this module.
 */
async function resolveServices() {
  const {
    getService,
    IEditorService,
    IEditorGroupsService,
    ITextModelService,
    IConfigurationService,
    IContextKeyService,
  } = await import("@codingame/monaco-vscode-api");
  const [editorService, groupsService, textModelService, configurationService, contextKeyService] =
    await Promise.all([
      getService(IEditorService),
      getService(IEditorGroupsService),
      getService(ITextModelService),
      getService(IConfigurationService),
      getService(IContextKeyService),
    ]);
  return {
    editorService,
    groupsService,
    configurationService,
    contextKeyService: contextKeyService as unknown as {
      createKey(key: string, value: boolean): { set(value: boolean): void; reset(): void };
    },
    textModelService: textModelService as unknown as {
      createModelReference(resource: URI): Promise<TextModelReference>;
    },
  };
}

type MarkdownServices = Awaited<ReturnType<typeof resolveServices>>;

/** The workbench problem a failed view-mode registration raises (#750). */
export const MARKDOWN_VIEW_MODES_UNAVAILABLE =
  "Markdown preview modes are unavailable: the Source / Preview / Side by side controls did not load";

/**
 * Register the markdown preview editor, its input, its serializer, the title-bar toggle and the
 * pair supervisor.
 *
 * Must run after `initialize()` and **before anything opens a file**, which is why `panes.tsx`
 * calls it: `services.ts` awaits `initSessionPanes()` as its last step, so piggybacking there is
 * the one hook guaranteed to be in place before `openFileEditor` can resolve a `.md`.
 *
 * ## Why the registrations come before the services
 *
 * "Before anything opens a file" is not the only deadline. The editor part restores its persisted
 * layout on its own schedule, and a serializer that is not registered when it does **drops that
 * tab** - silently, with no error, and looking exactly like a tab the user closed. So everything
 * needed to restore a tab (the pane, the resolver, the serializer) is registered off the *first*
 * await, one dynamic import deep, and the services are resolved on a promise nothing here blocks
 * on. Anything added above those three registrations pushes them behind the restore they exist to
 * beat.
 */
export function registerMarkdownEditor(): Promise<Disposable> {
  if (!isWorkbenchStarted()) return Promise.resolve(INERT);
  registration ??= (async () => {
    const {
      EditorPane,
      SimpleEditorInput,
      RegisteredEditorPriority,
      registerEditor,
      registerEditorPane,
      registerEditorSerializer,
    } = await import("@codingame/monaco-vscode-views-service-override");

    /** Resolved once, off to the side; see the header. `undefined` until it lands. */
    let resolved: MarkdownServices | undefined;
    const services = resolveServices().then((ready) => (resolved = ready));
    // Nothing awaits `services` until a user does something, so a rejection would otherwise be
    // an unhandled one - reported with no stack that names this file. Attaching a handler here
    // marks it handled; every real `await services` below still rejects and still reports.
    services.catch(() => {});

    /**
     * Identity is `(typeId, resource)`. The text editor's own input for the same file has a
     * different `typeId`, so the two are different editors to the editor part - which is what lets
     * `replaceEditors` swap one for the other in place, and what lets both be open at once.
     */
    class MarkdownPreviewInput extends SimpleEditorInput {
      static readonly ID = MARKDOWN_EDITOR_TYPE_ID;

      constructor(resource: URI) {
        super(resource);
        this.setName(markdownFileName(resource));
      }

      get typeId(): string {
        return MarkdownPreviewInput.ID;
      }

      /** Its folder, so two previews of same-named files read apart. See `tabDescription.ts`. */
      override getDescription(verbosity?: number): string {
        return this.resource === undefined ? "" : fileTabDescription(fromUriPath(this.resource.path), verbosity);
      }

      /**
       * The whole path on hover, as the source tab beside it hovers -- the machine's own spelling,
       * `C:/work/a.md` rather than the URI's `/c:/work/a.md`.
       */
      override getTitle(verbosity?: number): string {
        return this.resource === undefined ? this.getName() : fileTabTitle(this.getName(), fromUriPath(this.resource.path), verbosity);
      }

      override matches(other: unknown): boolean {
        if (other === this) return true;
        return other instanceof MarkdownPreviewInput && other.resource?.toString() === this.resource?.toString();
      }

      /**
       * `override` is spelled out so reopen-closed-editor and history navigation come back to the
       * preview. Without it the untyped form re-resolves through the glob, which happens to give
       * the same answer today and would stop doing so the moment a user editor association is set.
       */
      override toUntyped() {
        return { resource: this.resource!, options: { override: MARKDOWN_EDITOR_TYPE_ID } };
      }
    }

    /** Swap one editor for the other view of the same file, in place, in its own group. */
    async function swap(editor: unknown, resource: URI, toPreview: boolean, group: unknown): Promise<void> {
      const { editorService } = await services;
      await editorService.replaceEditors(
        [
          {
            editor: editor as Parameters<typeof editorService.replaceEditors>[0][0]["editor"],
            replacement: {
              resource,
              options: { override: toPreview ? MARKDOWN_EDITOR_TYPE_ID : TEXT_EDITOR_ID, pinned: true },
            },
          },
        ],
        group as Parameters<typeof editorService.replaceEditors>[1],
      );
    }

    // -- the halves of a pair, located ---------------------------------------

    interface Half {
      input: EditorInputLike;
      group: GroupLike;
    }

    function groups(): readonly GroupLike[] {
      return (resolved?.groupsService.groups ?? []) as unknown as readonly GroupLike[];
    }

    function isPreviewInput(input: EditorInputLike): boolean {
      return input.typeId === MARKDOWN_EDITOR_TYPE_ID;
    }

    /**
     * Every half of the given kind for `resource`, in group order.
     *
     * "Source" is anything holding this resource that is not our preview - deliberately, and not
     * because the file editor's `typeId` was too much trouble to name. Only two editors are
     * registered for `.md` here (this preview at `default`, the text editor below it), so the
     * alternative to "not the preview" is a hard-coded VS Code-internal type id that would silently
     * stop matching on an upgrade. A diff editor does not collide: `SideBySideEditorInput.resource`
     * is undefined, so it never matches the comparison above.
     */
    function findHalves(resource: string, want: "preview" | "source"): Half[] {
      const found: Half[] = [];
      for (const group of groups()) {
        for (const input of group.editors) {
          if (input.resource?.toString() !== resource) continue;
          if (isPreviewInput(input) !== (want === "preview")) continue;
          found.push({ input, group });
        }
      }
      return found;
    }

    function findHalf(resource: string, want: "preview" | "source"): Half | undefined {
      return findHalves(resource, want)[0];
    }

    /**
     * The source half a given preview should pair with: the **nearest unclaimed one**, measured in
     * group positions, never itself.
     *
     * Nearness is what keeps two pairs of the same document from cross-wiring. With previews in
     * groups 1 and 3 and sources in 0 and 2, taking the first unclaimed source in enumeration order
     * pairs the group-1 preview with the group-0 source and the group-3 preview with the group-2
     * one only by luck of iteration order; after a group is moved it is as likely to pair each
     * preview with the *other* one's editor, and then scrolling one source moves the wrong preview.
     * `claimed` alone cannot fix that - it enforces one-to-one, not who-with-whom.
     */
    function nearestSource(
      resource: string,
      previewGroup: GroupLike,
      claimed: ReadonlySet<EditorInputLike>,
    ): Half | undefined {
      const order = groups();
      const previewAt = order.indexOf(previewGroup);
      let best: Half | undefined;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const half of findHalves(resource, "source")) {
        if (half.group === previewGroup) continue;
        if (claimed.has(half.input)) continue;
        const at = order.indexOf(half.group);
        // Ties break towards the group *before* the preview, which is where side-by-side puts the
        // source: `at < previewAt` wins a tie with `at > previewAt` at the same distance.
        const distance = Math.abs(at - previewAt) * 2 + (at > previewAt ? 1 : 0);
        if (distance < bestDistance) {
          best = half;
          bestDistance = distance;
        }
      }
      return best;
    }

    /** This pane as a half, once `setInput` has given it an input and a group. */
    function ownHalf(entry: PaneEntry): Half | undefined {
      return entry.input && entry.group ? { input: entry.input, group: entry.group } : undefined;
    }

    /** Whether a half is still where it was: an input can be closed or moved between two awaits. */
    function stillOpen(half: Half): boolean {
      return groups().includes(half.group) && half.group.editors.includes(half.input);
    }

    /** The mounted pane for a preview half, if the pane has been built. */
    function paneFor(half: Half | undefined): PaneEntry | undefined {
      if (!half) return undefined;
      for (const entry of panes.values()) {
        if (entry.input === half.input && entry.group === half.group) return entry;
      }
      return undefined;
    }

    /** The source `refreshPairs` bound to this preview - the other half of *this* pair. */
    function sourcePairedWith(preview: Half | undefined): Half | undefined {
      const source = paneFor(preview)?.source;
      return source && stillOpen(source) ? source : undefined;
    }

    /** The preview whose pair claims this source, so a Source button acts on its own preview. */
    function previewPairedWith(source: Half | undefined): Half | undefined {
      if (!source) return undefined;
      for (const entry of panes.values()) {
        if (entry.source?.input !== source.input) continue;
        if (!entry.input || !entry.group) continue;
        const half = { input: entry.input, group: entry.group };
        if (stillOpen(half)) return half;
      }
      return undefined;
    }

    /**
     * The live `ICodeEditor` a group is showing for `resource`, if any.
     *
     * Read from **this group's** `activeEditorPane`, never from
     * `IEditorService.activeTextEditorControl`: that one follows focus, so it points at whatever
     * the user last clicked - very often the preview itself.
     */
    function codeEditorIn(group: GroupLike, resource: string): CodeEditorLike | undefined {
      const control = group.activeEditorPane?.getControl?.() as Partial<CodeEditorLike> | undefined;
      if (!control || typeof control.getTopForLineNumber !== "function") return undefined;
      if (typeof control.getModel !== "function") return undefined;
      if (control.getModel()?.uri?.toString() !== resource) return undefined;
      return control as CodeEditorLike;
    }

    // -- sync ----------------------------------------------------------------

    function editorSideOf(control: CodeEditorLike): EditorSide {
      const tops: LineTops = {
        lineCount: () => control.getModel()?.getLineCount() ?? 0,
        // View zones included: they occupy pixels between lines, and attributing them to no line
        // makes every anchor below one drift by their height.
        topForLine: (line) => control.getTopForLineNumber(line, true),
        contentHeight: () => control.getContentHeight(),
      };
      return {
        topLine: () => lineAtScrollTop(tops, control.getScrollTop()),
        revealLine(line) {
          const before = control.getScrollTop();
          const wanted = scrollTopForLine(tops, line);
          const limit = Math.max(0, control.getScrollHeight() - control.getLayoutInfo().height);
          control.setScrollTop(Math.max(0, Math.min(wanted, limit)));
          const after = control.getScrollTop();
          return { changed: after !== before, clamped: Math.abs(wanted - after) > 1 };
        },
        onDidScroll: (listener) =>
          // Vertical only: a horizontal scroll moves no source line and would otherwise re-align
          // the preview on every keystroke past the right edge.
          control.onDidScrollChange((event) => {
            if (event.scrollTopChanged) listener();
          }),
        domNode: () => control.getDomNode() ?? undefined,
      };
    }

    function detachSync(entry: PaneEntry): void {
      entry.sync?.dispose();
      entry.sync = undefined;
      entry.boundEditor = undefined;
    }

    function attachSync(entry: PaneEntry, control: CodeEditorLike | undefined): void {
      if (entry.boundEditor === control) return;
      detachSync(entry);
      if (!control) return;
      const container = entry.host.querySelector<HTMLElement>("[data-markdown-scroll]");
      const content = container?.querySelector<HTMLElement>("[data-markdown]");
      // The React body may not have mounted yet (a pane whose model is still resolving). Leaving
      // `boundEditor` unset means the next `refreshPairs` tries again, which is the dormant state
      // the spec asks for rather than a permanently unsynced pair.
      if (!container || !content) return;
      entry.boundEditor = control;
      const sync = createMarkdownScrollSync({
        preview: { container, content },
        editor: editorSideOf(control),
        settings: currentSyncSettings,
      });
      entry.sync = sync;
      // First alignment waits for images, because an image that lands afterwards moves every anchor
      // below it - and is bounded, because a provider read that never settles must not hold the
      // pane's first alignment forever.
      //
      // The identity check is against **this** sync, not against `entry.sync`: the wait can outlive
      // its own binding (the pane is retargeted, the pair is rebuilt), and an old document's
      // timeout firing into the new pair would yank the reader's scroll position back for reasons
      // nothing on screen explains.
      void whenImagesSettled(content).then(() => {
        if (entry.sync !== sync) return;
        sync.invalidate();
        sync.syncPreviewToEditor();
      });
    }

    /**
     * Recompute every pane's mode and sync binding.
     *
     * Cheap and total rather than incremental: the events that can change a pair are numerous
     * (open, close, move, group add/remove, group merge, active-editor change) and an incremental
     * update has to be right about all of them. Recomputing from the group list is right about all
     * of them by construction, and the list is a handful of entries.
     */
    function refreshPairs(): void {
      const claimed = new Set<EditorInputLike>();
      for (const entry of panes.values()) {
        const resource = entry.resource?.toString();
        if (!resource || !entry.group) {
          detachSync(entry);
          continue;
        }
        const source = nearestSource(resource, entry.group, claimed);
        if (source) claimed.add(source.input);
        entry.source = source;
        const mode = deriveViewMode({ preview: true, source: Boolean(source) });
        attachSync(entry, source ? codeEditorIn(source.group, resource) : undefined);
        if (entry.mode !== mode) {
          entry.mode = mode;
          entry.repaint();
          // The repaint replaced the DOM the sync was measuring; rebind against the new nodes.
          const control = entry.boundEditor;
          detachSync(entry);
          attachSync(entry, control);
        }
      }
    }

    // -- mode transitions ----------------------------------------------------

    /**
     * Mode transitions, serialised per document.
     *
     * Each transition is several awaits long (open beside, then replace in place) and every step
     * fires group events that re-derive the pairs. Two clicks in quick succession would otherwise
     * interleave: the second reads the halves the first has not finished moving, and the pair ends
     * up in a composition neither click asked for - or the first resumes and swaps an input that no
     * longer exists. Queueing per resource makes each transition see a settled workbench.
     */
    const transitions = new Map<string, Promise<void>>();

    function setViewMode(resource: URI, target: MarkdownViewMode, from?: Half): Promise<void> {
      const key = resource.toString();
      const queued = (transitions.get(key) ?? Promise.resolve())
        .catch(() => {})
        .then(() => applyViewMode(resource, target, from))
        .catch((err: unknown) => {
          /**
           * Every caller fires and forgets, so a rejection would otherwise be an *unhandled* one -
           * reported with no stack that names this file, and on screen indistinguishable from a
           * button that did nothing at all. Reported here and swallowed: nothing is left
           * inconsistent by a failed transition, because the mode is derived from the tabs rather
           * than stored, so the next click re-derives from whatever is actually open.
           *
           * Reported **to the user**, not only to the console. `Source` and `Preview` are buttons,
           * and the console line was the whole of the feedback for a click that did nothing - in a
           * packaged build, where there is no console, that is silence. Keyed on the document, so
           * repeatedly pressing a broken toggle replaces its own message instead of stacking.
           */
          reportWorkbenchProblem(`Could not switch ${markdownFileName(resource)} to ${target}`, err);
        });
      transitions.set(
        key,
        queued.finally(() => {
          if (transitions.get(key) === queued) transitions.delete(key);
        }),
      );
      return queued;
    }

    /**
     * Move a document to a view mode.
     *
     * `from` is **the half that asked**, and it is what makes mode per-pair rather than per-URI: a
     * document open as two independent pairs has two Source buttons, and clicking the second one
     * must not close the first pair's preview. Without it every transition would act on whichever
     * half `findHalf` happened to enumerate first.
     *
     * **Two pairs of one document are not reachable from the UI today, and this is untested.**
     * Measured rather than assumed: the Explorer reuses the live input, `openEditor` on an
     * already-open input reveals it instead of duplicating, and `workbench.action.splitEditorRight`
     * does not duplicate a custom editor pane - so there is no gesture that produces a second
     * preview, and no e2e can drive the case. The binding is here because it is the correct shape
     * and because the spec requires it, not because a test proves it; a route that does produce a
     * second pair should arrive with the test this could not have.
     *
     * Side by side always ends up **source on the left, preview on the right**, which is VS Code's
     * arrangement and the one every screenshot and every muscle memory expects. Getting there from
     * a lone preview therefore opens the preview to the side *first* and then turns the original
     * tab into the source: doing it the other way round would leave the preview on the left.
     */
    async function applyViewMode(resource: URI, target: MarkdownViewMode, from?: Half): Promise<void> {
      /**
       * The one refusal, and it is checked here rather than at each call site because there are
       * four of them: the pane's button, the title-bar action, the palette entry and
       * `MARKDOWN_SET_MODE_COMMAND`. Two are gated on the same condition already - this is what
       * answers for the two that cannot be (the palette carries no `when`; see `paletteAction`).
       */
      if (target === "sideBySide" && !canOpenMarkdownToTheSide()) {
        reportWorkbenchProblem(MARKDOWN_SIDE_BY_SIDE_UNAVAILABLE, MARKDOWN_SIDE_BY_SIDE_HINT);
        return;
      }
      const { editorService, groupsService } = await services;
      const key = resource.toString();
      const asked = from && stillOpen(from) ? from : undefined;
      const askedIsPreview = asked ? isPreviewInput(asked.input) : false;
      const preview = askedIsPreview ? asked : previewPairedWith(asked) ?? findHalf(key, "preview");
      const source = askedIsPreview
        ? sourcePairedWith(asked) ?? findHalf(key, "source")
        : (asked ?? findHalf(key, "source"));
      if (!preview && !source) return;

      /**
       * Both single modes collapse onto **the source's group**, which is the group the pair began
       * in whichever way it was entered: from Preview, the preview is opened to the side and the
       * original tab is turned into the source; from Source, the preview is opened to the side and
       * the original tab is left alone. So closing the *added* half is closing the preview, and
       * leaving side by side that way gives the split back - VS Code removes the emptied group by
       * itself.
       *
       * Closing the source instead is what this used to do for Preview, and it is wrong in a way
       * the pane cannot show: `data-markdown-mode` reads `preview` either way, because the mode is
       * derived from which halves are open and says nothing about how many columns the reader is
       * now looking at. The preview stayed stranded in the column side by side had opened, the
       * group it came from kept whatever else was in it (in this app, always a session tab), and
       * the next side by side split *that* column again - one narrower on every round trip.
       */
      if (target === "preview") {
        if (!preview && source) return swap(source.input, resource, true, source.group);
        if (preview && source) {
          await preview.group.closeEditor(preview.input);
          // Re-resolved rather than merely re-checked. The close is an await, and a half is a
          // `(input, group)` pair: a source *moved* to another group during it reads as gone from
          // the tuple we captured, and treating that as "there is no source" would end a Preview
          // transition in Source mode - the document left as text, which is not what was asked for.
          const surviving = stillOpen(source) ? source : findHalf(key, "source");
          if (surviving) await swap(surviving.input, resource, true, surviving.group);
        }
        return;
      }
      if (target === "source") {
        if (!source && preview) return swap(preview.input, resource, false, preview.group);
        if (preview && source) {
          await preview.group.closeEditor(preview.input);
          source.group.focus();
        }
        return;
      }
      if (preview && source) {
        /**
         * Already two columns - so reveal the rendered half rather than returning.
         *
         * "Open Preview to the Side" is offered on a `.md` title bar in every mode, because the
         * clause that would hide it in side by side is one only a context key we do not have could
         * express. A control that is offered and does nothing when pressed is the reported bug, not
         * a smaller version of it; revealing the preview is both a response and the one VS Code's
         * own `showPreviewToSide` gives when the preview is already open.
         */
        preview.group.focus();
        return;
      }
      /**
       * `openEditor` is overloaded (typed input vs untyped), and `Parameters<typeof …>` resolves to
       * the *last* overload - which forces the wrong one and rejects the resource form. The cast is
       * to the shape actually being called, not a widening.
       */
      const openBeside = editorService.openEditor as unknown as (
        editor: { resource: URI; options?: Record<string, unknown> },
        group?: number,
      ) => Promise<unknown>;
      const activate = groupsService.activateGroup as unknown as (group: GroupLike) => void;

      if (preview) {
        // `SIDE_GROUP` is resolved against the *active* group, so the anchor has to be the group
        // the preview is in - otherwise the second half lands beside whatever the user last used.
        activate(preview.group);
        await openBeside(
          { resource, options: { override: MARKDOWN_EDITOR_TYPE_ID, pinned: true } },
          SIDE_GROUP,
        );
        await swap(preview.input, resource, false, preview.group);
        return;
      }
      if (source) {
        activate(source.group);
        await openBeside(
          { resource, options: { override: MARKDOWN_EDITOR_TYPE_ID, pinned: true } },
          SIDE_GROUP,
        );
      }
    }

    // -- the pane ------------------------------------------------------------

    class MarkdownPreviewPane extends EditorPane {
      private host: HTMLElement | undefined;

      constructor(group: ConstructorParameters<typeof EditorPane>[1]) {
        super(MARKDOWN_EDITOR_TYPE_ID, group);
      }

      protected createEditor(parent: HTMLElement): void {
        const host = document.createElement("div");
        host.style.height = "100%";
        host.style.width = "100%";
        host.style.overflow = "hidden";
        host.setAttribute("data-cadre-markdown-pane", "");
        parent.appendChild(host);
        this.host = host;
      }

      override async setInput(
        input: Parameters<InstanceType<typeof EditorPane>["setInput"]>[0],
        options: Parameters<InstanceType<typeof EditorPane>["setInput"]>[1],
        context: Parameters<InstanceType<typeof EditorPane>["setInput"]>[2],
        token: Parameters<InstanceType<typeof EditorPane>["setInput"]>[3],
      ): Promise<void> {
        await super.setInput(input, options, context, token);
        const typed = input as MarkdownPreviewInput;
        const resource = typed.resource;
        const host = this.host;
        if (!host || !resource) return;
        host.setAttribute("data-markdown-resource", resource.toString());

        // Retargeting a reused pane: drop the previous file's model reference first, or the
        // listener below would keep repainting this pane from a document it no longer shows.
        this.releaseModel();

        const { textModelService } = await services;
        // Checked before the model load as well as after it. The service wait is a second place
        // this method can be overtaken - a pane disposed or retargeted during it would otherwise
        // go on to load a file for an input nobody is showing.
        if (token.isCancellationRequested || this.host !== host) return;
        const reference = await textModelService.createModelReference(resource);
        // The pane can be disposed or retargeted while that resolves. Releasing the reference we
        // just took is the whole cleanup: a leaked model reference keeps a file loaded forever.
        if (token.isCancellationRequested || this.host !== host) {
          reference.dispose();
          return;
        }
        const model = reference.object.textEditorModel;
        const existing = panes.get(this);
        const entry: PaneEntry =
          existing ??
          ({
            host,
            mode: "preview",
            repaint: () => {},
          } as unknown as PaneEntry);
        entry.host = host;
        entry.input = typed as unknown as EditorInputLike;
        entry.resource = resource;
        entry.group = this.group as unknown as GroupLike;
        // `ownHalf()` rather than the resource alone: a mode button acts on **this** pane's pair.
        // Two independent previews of one file have two Source buttons, and the second must not
        // close the first pair's preview - see `applyViewMode`.
        const body = () => (
          <MarkdownDocument
            name={markdownFileName(resource)}
            text={model.getValue()}
            mode={entry.mode}
            onSetMode={(next) => void setViewMode(resource, next, ownHalf(entry))}
            baseUri={resource.toString()}
            loadImage={loadDocumentImage}
            sideBySideAvailable={canOpenMarkdownToTheSide()}
          />
        );
        entry.repaint = () => entry.portal.update(body());
        if (existing) entry.repaint();
        else {
          entry.portal = addPortal(host, body());
          panes.set(this, entry);
        }
        entry.modelRef = reference;
        // `entry`, not `entry.repaint`: `setInput` reassigns that on every retarget, and a
        // coalescer holding the old closure would paint the previous file into this pane.
        entry.coalescedRepaint = createRepaintCoalescer(() => entry.repaint());
        entry.contentListener = model.onDidChangeContent(() => {
          // Coalesced, because a repaint is the whole document; see MARKDOWN_REPAINT_MS.
          entry.coalescedRepaint?.schedule();
          // **Not** coalesced. The document changed under the map, so every anchor below the edit
          // has moved *now*; deferring this leaves the two panes scrolling to stale lines for as
          // long as the window lasts, which is a correctness bug rather than a slow paint.
          entry.sync?.invalidate();
        });
        this.installReveal(entry, resource);
        refreshPairs();
      }

      /**
       * Double-click in the preview reveals the source, as VS Code's preview does.
       *
       * It transitions to **side by side** rather than replacing the preview: a reader who
       * double-clicks a paragraph wants to see the text that produced it, and silently swapping the
       * pane away takes the thing they were reading off the screen to show them the thing they
       * asked about.
       *
       * Delegated on the pane host, which outlives every repaint, so this is installed once.
       */
      private installReveal(entry: PaneEntry, resource: URI): void {
        if (entry.revealListener) return;
        const onDoubleClick = (event: MouseEvent) => {
          const container = entry.host.querySelector<HTMLElement>("[data-markdown-scroll]");
          const content = container?.querySelector<HTMLElement>("[data-markdown]");
          if (!container || !content) return;
          /**
           * The **document** reveals its source; the switch above it does not.
           *
           * This listener is delegated on the pane host so it survives every repaint, which also
           * means it sees double-clicks on the mode buttons. A reader who presses Preview twice -
           * the natural response to a click that looks like it did nothing - was getting two mode
           * changes *and* a request for side by side, and landed in the mode they had just left.
           */
          if (!container.contains(event.target as Node)) return;
          // Anchors are excluded for the same reason VS Code excludes them: double-clicking a link
          // is a click, and turning it into a navigation *and* a mode change is two surprises.
          for (let node = event.target as HTMLElement | null; node; node = node.parentElement) {
            if (node.tagName === "A") return;
          }
          const geometry = previewGeometry(container);
          const offset = event.clientY - geometry.containerTop + geometry.scrollTop;
          /**
           * The map is built from the DOM here, **not** taken from `entry.sync`.
           *
           * In Preview mode there is no sync - that is the whole point of the gesture - so reading
           * the map through it would make `line` null in exactly the case this exists for. And the
           * line is the *clicked* one: handing off to `syncEditorToPreview()` instead would reveal
           * whatever is at the top of the pane, which is not what the reader pointed at.
           */
          const line = lineAtOffset(offset, collectCodeLines(content), geometry);
          void (async () => {
            await setViewMode(resource, "sideBySide", ownHalf(entry));
            if (line === null) return;
            // The transition's own group events have run `refreshPairs`, but running it again is
            // free and makes this independent of that ordering.
            refreshPairs();
            const source = entry.source;
            const control = source ? codeEditorIn(source.group, resource.toString()) : undefined;
            // The editor's own scroll event then carries the preview to the same line, which is
            // what VS Code does too: the reader asked to see this paragraph's source, and the two
            // panes agreeing about where that is is the point of the mode they just entered.
            if (control) editorSideOf(control).revealLine(line);
          })();
        };
        entry.host.addEventListener("dblclick", onDoubleClick);
        entry.revealListener = () => entry.host.removeEventListener("dblclick", onDoubleClick);
      }

      override clearInput(): void {
        this.unmount();
        this.host?.removeAttribute("data-markdown-resource");
        super.clearInput();
      }

      override layout(dimension: { width: number; height: number }): void {
        if (!this.host) return;
        this.host.style.width = `${dimension.width}px`;
        this.host.style.height = `${dimension.height}px`;
        // A resize changes every anchor's box. The observer inside the sync covers this too; doing
        // it here as well costs nothing and covers the frame before the observer fires.
        panes.get(this)?.sync?.invalidate();
      }

      override focus(): void {
        super.focus();
        this.host?.querySelector<HTMLElement>("[data-markdown-mode-button]")?.focus();
      }

      override dispose(): void {
        // Synchronous, and before super.dispose() detaches the container.
        this.unmount();
        super.dispose();
      }

      private releaseModel(): void {
        const entry = panes.get(this);
        if (!entry) return;
        entry.contentListener?.dispose();
        entry.modelRef?.dispose();
        // A repaint queued for the document being let go would otherwise land in a pane that has
        // moved on - and, after `unmount`, into a disposed portal.
        entry.coalescedRepaint?.cancel();
        entry.contentListener = undefined;
        entry.coalescedRepaint = undefined;
        entry.modelRef = undefined;
      }

      private unmount(): void {
        const entry = panes.get(this);
        if (!entry) return;
        this.releaseModel();
        detachSync(entry);
        entry.revealListener?.();
        entry.revealListener = undefined;
        entry.portal.dispose();
        panes.delete(this);
        // The other half of a dissolved pair has to notice: its mode falls back to `preview`.
        refreshPairs();
      }
    }

    const registrations: Disposable[] = [
      registerEditorPane(MARKDOWN_EDITOR_TYPE_ID, "Markdown Preview", MarkdownPreviewPane, [MarkdownPreviewInput]),
      registerEditor(
        MARKDOWN_GLOB,
        {
          id: MARKDOWN_EDITOR_TYPE_ID,
          label: "Markdown Preview",
          /**
           * `default` beats the built-in text editor: the resolver drops the editor whose id is
           * `default` from the candidate list and takes the highest-ranked survivor, so anything
           * at `builtin` or above wins. `option` ranks *below* that floor and is never chosen.
           *
           * Diff and merge stay at `option` so a `.md` in a diff view is still two text panes.
           * Belt and braces - we supply no `createDiffEditorInput`, and the resolver filters
           * registrations without one out of those paths - but the failure it prevents (an
           * unreadable diff) is worth two lines.
           */
          priority: {
            editor: RegisteredEditorPriority.default,
            diff: RegisteredEditorPriority.option,
            merge: RegisteredEditorPriority.option,
          },
        },
        { canSupportResource: (resource: URI) => canPreviewMarkdown(resource) },
        {
          createEditorInput: ({ resource }: { resource: URI }) => ({
            // Reuse the live input when this file is already previewed somewhere: `matches()`
            // would de-duplicate a second instance anyway, but reusing keeps the editor part
            // from constructing and immediately discarding one on every reveal.
            editor: findPreviewInput(resource) ?? new MarkdownPreviewInput(resource),
          }),
        } as unknown as Parameters<typeof registerEditor>[3],
      ),
      registerEditorSerializer(
        MARKDOWN_EDITOR_TYPE_ID,
        class {
          canSerialize(): boolean {
            return true;
          }
          serialize(editor: unknown): string | undefined {
            const resource = (editor as MarkdownPreviewInput).resource;
            return resource ? JSON.stringify({ v: 1, uri: resource.toString() }) : undefined;
          }
          /**
           * Anything this build cannot read exactly is declined (`undefined`), which drops that one
           * tab and restores the rest - the same rollback contract `sessionEditorInput.ts` spells
           * out at length.
           *
           * No mode is persisted here, and that is the design rather than an omission: the mode is
           * derived from which tabs came back, so restore adopts the layout instead of arguing
           * with it. See the file header.
           */
          deserialize(_instantiationService: unknown, raw: string) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch {
              return undefined;
            }
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
            const payload = parsed as { v?: unknown; uri?: unknown };
            if (payload.v !== 1 || typeof payload.uri !== "string") return undefined;
            return new MarkdownPreviewInput(URI.parse(payload.uri));
          }
        } as unknown as Parameters<typeof registerEditorSerializer>[1],
      ),
    ];

    let disposed = false;

    /**
     * Everything with no restore deadline: the title-bar toggle, the mode command, the settings
     * subscription and the group supervisor.
     *
     * None of it has to beat the editor part's layout restore, and all of it needs services or
     * further modules. Nothing above may move down here - a restored tab depends on all three
     * registrations landing off the first await.
     */
    void (async () => {
      const [
        { MenuRegistry, MenuId },
        { CommandsRegistry },
        { ContextKeyExpr },
        { Registry },
        configuration,
        ready,
      ] = await Promise.all([
        import("@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions"),
        import("@codingame/monaco-vscode-api/vscode/vs/platform/commands/common/commands"),
        import("@codingame/monaco-vscode-api/vscode/vs/platform/contextkey/common/contextkey"),
        import("@codingame/monaco-vscode-api/vscode/vs/platform/registry/common/platform"),
        import("@codingame/monaco-vscode-api/vscode/vs/platform/configuration/common/configurationRegistry"),
        services,
      ]);
      const { editorService, groupsService, configurationService, contextKeyService } = ready;
      // Before anything is registered, not after. `dispose()` may have run while those imports
      // were in flight, and registering into a torn-down workbench only to unregister a tick
      // later fires registry events and can collide with the next registration's command id.
      if (disposed) return;

      /**
       * Declare the two sync settings, so they are real settings rather than constants with an
       * aspirational name: registering the schema is what puts them in the Settings editor, gives
       * them their defaults, and makes `getValue` return `true` before anyone has touched them.
       * The ids are VS Code's own, so a user who knows one product can guess the other.
       */
      Registry.as<{ registerConfiguration(node: unknown): void }>(configuration.Extensions.Configuration)
        .registerConfiguration({
          id: "markdown",
          order: 20,
          title: "Markdown",
          type: "object",
          properties: {
            [SYNC_SETTING_KEYS.previewFollowsEditor]: {
              type: "boolean",
              default: true,
              description: "Scroll the markdown preview to follow the source editor.",
            },
            [SYNC_SETTING_KEYS.editorFollowsPreview]: {
              type: "boolean",
              default: true,
              description: "Scroll the source editor to follow the markdown preview.",
            },
          },
        });

      const readConfiguration = () => {
        const read = (key: string): boolean => {
          const value = (configurationService as unknown as { getValue(key: string): unknown }).getValue(key);
          return value === undefined ? true : value !== false;
        };
        syncSettings = {
          previewFollowsEditor: read(SYNC_SETTING_KEYS.previewFollowsEditor),
          editorFollowsPreview: read(SYNC_SETTING_KEYS.editorFollowsPreview),
        };
      };
      readConfiguration();

      /**
       * The half the command should act on: **the editor the user is looking at**, in its group.
       *
       * `setViewMode` takes a `from` for the same reason the pane's own buttons pass one - it is
       * what makes a mode per-pair rather than per-URI. A command that passed nothing would act on
       * whichever half `findHalf` enumerated first, which is the wrong pair as soon as one document
       * is open twice.
       */
      const activeHalf = (): Half | undefined => {
        const input = editorService.activeEditor as unknown as EditorInputLike | undefined;
        const group = groupsService.activeGroup as unknown as GroupLike | undefined;
        return input && group ? { input, group } : undefined;
      };

      const setMode = (mode: MarkdownViewMode): void => {
        const resource = (editorService.activeEditor as { resource?: URI } | undefined)?.resource;
        if (!resource || !canPreviewMarkdown(resource)) return;
        void setViewMode(resource, mode, activeHalf());
      };

      /** `.md` is on screen at all - true of both views of the file, which every mode needs. */
      const whenMarkdown = ContextKeyExpr.equals("resourceExtname", ".md");
      /** …and which of the two views it is, so the title bar offers the one you are not in. */
      const whenRendered = ContextKeyExpr.and(
        whenMarkdown,
        ContextKeyExpr.equals("activeEditor", MARKDOWN_EDITOR_TYPE_ID),
      );
      const whenSource = ContextKeyExpr.and(
        whenMarkdown,
        ContextKeyExpr.notEquals("activeEditor", MARKDOWN_EDITOR_TYPE_ID),
      );

      /**
       * …and whether there is a column to open into at all.
       *
       * A context key of our own rather than a `when` reading the store, because the title toolbar
       * evaluates its clauses itself and re-evaluates them when a key it depends on changes - which
       * is what makes the button appear and disappear with the layout setting instead of only at
       * the moment a `.md` is opened. Global scope (the service resolved here is the root one), so
       * every group's scoped service inherits it.
       */
      const sideKey = contextKeyService.createKey(MARKDOWN_SIDE_AVAILABLE_KEY, canOpenMarkdownToTheSide());
      const whenSideAvailable = ContextKeyExpr.and(
        whenMarkdown,
        ContextKeyExpr.has(MARKDOWN_SIDE_AVAILABLE_KEY),
      );

      type WhenClause = ReturnType<typeof ContextKeyExpr.and>;
      const titleAction = (id: string, title: string, icon: string, when: WhenClause, order: number) =>
        MenuRegistry.appendMenuItem(MenuId.EditorTitle, {
          group: "navigation",
          order,
          command: { id, title, icon: { id: icon } },
          when,
        });

      /**
       * The palette entries carry **no `when`**, and that is measured rather than lazy.
       *
       * The palette evaluates its clauses against the *global* context key service, and
       * `resourceExtname` is not the editor's there - it follows the Explorer's focus, so it reads
       * `""` for a file that is open and rendered. Gating on it would hide these commands in
       * exactly the mode they are the escape hatch for. They already no-op on a non-markdown
       * editor, so an always-listed entry costs three rows and buys the guarantee.
       */
      const paletteAction = (id: string, title: string) =>
        MenuRegistry.appendMenuItem(MenuId.CommandPalette, { command: { id, title } });

      const late: Disposable[] = [
        configurationService.onDidChangeConfiguration(readConfiguration),
        CommandsRegistry.registerCommand(MARKDOWN_SET_MODE_COMMAND, (_accessor: unknown, mode: unknown) => {
          if (mode !== "source" && mode !== "preview" && mode !== "sideBySide") return;
          setMode(mode);
        }),
        CommandsRegistry.registerCommand(MARKDOWN_SHOW_SOURCE_COMMAND, () => setMode("source")),
        CommandsRegistry.registerCommand(MARKDOWN_SHOW_PREVIEW_COMMAND, () => setMode("preview")),
        CommandsRegistry.registerCommand(MARKDOWN_SHOW_PREVIEW_TO_SIDE_COMMAND, () => setMode("sideBySide")),

        // `resourceExtname` is filled in per active editor by the workbench, in the *group's* scoped
        // context service - which is what the editor title toolbar reads, and which is why these
        // clauses work here and would not in the palette.
        titleAction(MARKDOWN_SHOW_PREVIEW_COMMAND, "Open Preview", "preview", whenSource, 100),
        titleAction(MARKDOWN_SHOW_SOURCE_COMMAND, "Open Source", "go-to-file", whenRendered, 100),
        titleAction(
          MARKDOWN_SHOW_PREVIEW_TO_SIDE_COMMAND,
          "Open Preview to the Side",
          "open-preview",
          whenSideAvailable,
          101,
        ),

        paletteAction(MARKDOWN_SHOW_SOURCE_COMMAND, "Markdown: Open Source"),
        paletteAction(MARKDOWN_SHOW_PREVIEW_COMMAND, "Markdown: Open Preview"),
        paletteAction(MARKDOWN_SHOW_PREVIEW_TO_SIDE_COMMAND, "Markdown: Open Preview to the Side"),

        /**
         * The layout setting is live, so both surfaces gated on it have to be.
         *
         * The context key drives the title-bar button; the repaint drives the labelled switch
         * inside every open pane, which reads the flag at paint time and would otherwise keep
         * whichever answer it was last painted with. `repaint` and not `refreshPairs`: no pair has
         * changed composition, so `refreshPairs` would compare modes, find them equal and paint
         * nothing.
         */
        {
          dispose: onEditorLayoutEnforcedChange(() => {
            sideKey.set(canOpenMarkdownToTheSide());
            for (const entry of panes.values()) entry.repaint();
          }),
        },
        // Leaving the key set after teardown would leave the clause above true for whoever
        // registers next; `reset` puts it back to undefined, which `has` reads as false.
        { dispose: () => sideKey.reset() },
      ];

      /**
       * Re-derive every pair whenever the workbench moves a tab.
       *
       * Subscribed per group and refreshed as groups come and go, because `onDidModelChange` is a
       * group-level event: a tab dragged into a group added after boot would otherwise never be
       * noticed, and that is exactly the "either tab moved to another group" case.
       */
      const groupListeners = new Map<GroupLike, Disposable[]>();
      const watchGroups = () => {
        const live = new Set(groups());
        for (const [group, subscriptions] of groupListeners) {
          if (live.has(group)) continue;
          for (const subscription of subscriptions) subscription.dispose();
          groupListeners.delete(group);
        }
        for (const group of live) {
          if (groupListeners.has(group)) continue;
          groupListeners.set(group, [
            group.onDidModelChange(() => refreshPairs()),
            group.onDidActiveEditorChange(() => refreshPairs()),
          ]);
        }
        refreshPairs();
      };
      late.push(
        groupsService.onDidAddGroup(watchGroups),
        groupsService.onDidRemoveGroup(watchGroups),
        { dispose: () => {
          for (const subscriptions of groupListeners.values()) {
            for (const subscription of subscriptions) subscription.dispose();
          }
          groupListeners.clear();
        } },
      );
      // After the layout restore, so the first pass adopts the tabs the workbench recreated
      // rather than running against an empty editor part.
      await groupsService.mainPart.whenRestored;
      if (disposed) {
        for (const item of late) item.dispose();
        return;
      }
      watchGroups();
      registrations.push(...late);
    })().catch((err: unknown) => {
      // These are affordances; losing them must not surface as an unhandled rejection with no
      // context. The pane, the resolver and the serializer are already registered by here, so the
      // preview still works - the toggle and the sync are what is missing, and a user looking for
      // the Source/Preview buttons is owed the reason they are not there (#750).
      reportWorkbenchProblem(MARKDOWN_VIEW_MODES_UNAVAILABLE, err, { offerReload: true });
    });

    /**
     * The live preview input for this file, when there is one.
     *
     * Returns `undefined` before the services land, which is a real state now that registration no
     * longer waits for them: the caller then constructs an input the editor part de-duplicates
     * through `matches()`, so the answer is a wasted allocation rather than a second tab.
     */
    function findPreviewInput(resource: URI): MarkdownPreviewInput | undefined {
      const wanted = resource.toString();
      for (const group of resolved?.groupsService.groups ?? []) {
        for (const editor of group.editors) {
          if (editor instanceof MarkdownPreviewInput && editor.resource?.toString() === wanted) return editor;
        }
      }
      return undefined;
    }

    return {
      dispose() {
        disposed = true;
        for (const item of registrations) item.dispose();
        registration = undefined;
      },
    };
  })().catch((err: unknown) => {
    // A rejection must not be cached: `??=` would hand the same failure to every later caller for
    // the life of the page, so a workbench start that got this far and failed here could never be
    // retried. Dropped, then rethrown so *this* caller still hears it.
    registration = undefined;
    throw err;
  });
  return registration;
}
