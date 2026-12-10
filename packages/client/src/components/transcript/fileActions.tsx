/**
 * The floating toolbar on a file named in a conversation (#1378, #1379, #1386).
 *
 * A click on a file link still does what it always did — open it in Cadre. This is the *other*
 * ways to open it, drawn over the link on hover or focus: show it in the file manager, open it with
 * the program the OS associates with it, copy its path. The same toolbar sits on a video
 * tile whose bytes came from a file, which is what "the artifact" means in those issues.
 *
 * # Who decides what
 *
 * The two native actions are a daemon command (`fs.openNative`), and the daemon decides whether they
 * happen: only for a client on its own socket, only inside a project, a worktree or this session's
 * directory, and never to *run* something without the person saying so. What this file decides is
 * only whether to **offer** them — {@link nativeAvailability} — so a reader is not handed a button
 * that can only fail:
 *
 * - no Tauri shell (a plain browser tab): **hidden**. A browser is a relay client; there is no
 *   desktop of this machine's for it to open anything on.
 * - a session on another machine, or this machine reached through a relay: **shown disabled**,
 *   saying why, because "where is the button" is a worse question than "why is it grey".
 *
 * # Running something
 *
 * Opening `setup.exe` or `build.sh` with its default program runs it. The daemon refuses that with
 * `executable`; this file catches the refusal, asks, and only then asks the daemon again with
 * `allowExecutable`. Asking the daemon rather than keeping a list here means one list, in Rust, and a
 * client that guessed wrong cannot run anything by omission.
 */

import { useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { TFunction } from "i18next";
import { Check, Copy, ExternalLink, FolderOpen, PanelRight } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import type { ContentAction } from "../ContentContextMenu.js";
import { buttonVariants, Button } from "../ui/button.js";
import { Tooltip } from "../ui/tooltip.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.js";
import { baseName } from "./turnImages.js";

/** The daemon's two native verbs, as this client offers them. */
export interface NativeFileActions {
  /**
   * Why the native actions cannot run here, as a sentence for the tooltip — or `undefined` when they
   * can. A host with **no** `NativeFileActions` at all hides them instead (a browser tab).
   */
  readonly unavailable?: string | undefined;
  reveal(path: string): Promise<void>;
  open(path: string, allowExecutable: boolean): Promise<void>;
}

/**
 * Whether to offer the native actions for a session on `machineId`. Pure, so the rule is tested
 * without a store or a Tauri shell.
 *
 * Local means **the local context's own machine, while the local context is the active one**. The
 * same machine reached through a relay is not local for this purpose: the command would travel over
 * the relay, and the daemon refuses every relay caller.
 */
export function nativeAvailability(input: {
  tauri: boolean;
  activeContextId: string | undefined;
  localMachineId: string | undefined;
  machineId: string;
}): "hidden" | "available" | "elsewhere" | "relay" {
  if (!input.tauri) return "hidden";
  // Through a server, whichever machine it is: the command would travel over the relay.
  if (input.activeContextId !== "local") return "relay";
  const local =
    input.localMachineId !== undefined &&
    input.localMachineId.toLowerCase() === input.machineId.toLowerCase();
  return local ? "available" : "elsewhere";
}

/**
 * Pretend there is (or is not) a desktop shell, for the scenario harness only: the scenarios run in
 * a plain browser, where the native actions are rightly hidden, and a screenshot of the toolbar the
 * desktop app draws needs them drawn. `undefined` restores the real answer.
 */
let shellOverride: boolean | undefined;
export function setNativeShellForScenarios(on: boolean | undefined): void {
  shellOverride = on;
}

/** Is there a desktop shell to hand a file to? The real check, unless a scenario said otherwise. */
export function hasNativeShell(isTauri: () => boolean): boolean {
  return shellOverride ?? isTauri();
}

/** Did the daemon refuse because opening would run the file? */
export function isExecutableRefusal(error: unknown): boolean {
  return (error as { denied?: unknown } | undefined)?.denied === "executable";
}

/** Actions registered by a right-clicked `FileLink` for `ContentContextMenu`. */
export interface FileLinkContextTarget {
  readonly path: string;
  readonly native: NativeFileActions | undefined;
  readonly openInCadre: () => void;
  readonly onFailure: (message: string | undefined) => void;
  readonly onConfirmRun: () => void;
}

const fileLinkTargets = new WeakMap<Event, FileLinkContextTarget>();

/** Attach this file link's actions to a `contextmenu` event so `ContentContextMenu` can show them. */
export function registerFileLinkContextTarget(
  event: ReactMouseEvent<HTMLElement>,
  target: FileLinkContextTarget,
): void {
  fileLinkTargets.set(event.nativeEvent, target);
}

/** Build the right-click menu groups for a `FileLink`, or `undefined` when another surface was clicked. */
export function fileLinkContextActions(
  event: MouseEvent,
  t: TFunction,
): { path: string; groups: ContentAction[][] } | undefined {
  const target = fileLinkTargets.get(event);
  if (!target) return undefined;
  const { path, native, openInCadre, onFailure, onConfirmRun } = target;
  const blocked = native?.unavailable;
  const report = (error: unknown) =>
    onFailure(
      t("session.transcript.fileOpenFailed", {
        reason: error instanceof Error ? error.message : String(error),
      }),
    );

  const primary: ContentAction[] = [
    {
      label: t("session.transcript.fileActionOpenInCadre"),
      icon: PanelRight,
      actionId: "cadre",
      run: () => openInCadre(),
    },
  ];
  if (native !== undefined) {
    primary.push(
      {
        label: t("session.transcript.fileActionReveal"),
        icon: FolderOpen,
        actionId: "reveal",
        disabled: blocked !== undefined,
        title: blocked,
        run: () => {
          if (blocked !== undefined) return;
          onFailure(undefined);
          void native.reveal(path).catch(report);
        },
      },
      {
        label: t("session.transcript.fileActionOpenDefault"),
        icon: ExternalLink,
        actionId: "open",
        disabled: blocked !== undefined,
        title: blocked,
        run: () => {
          if (blocked !== undefined) return;
          onFailure(undefined);
          void native.open(path, false).catch((error: unknown) => {
            if (isExecutableRefusal(error)) onConfirmRun();
            else report(error);
          });
        },
      },
    );
  }

  const secondary: ContentAction[] = [
    {
      label: t("session.transcript.fileActionCopyPath"),
      icon: Copy,
      actionId: "copy",
      run: () => {
        void (navigator.clipboard?.writeText(path) ?? Promise.reject(new Error("no clipboard"))).catch(() =>
          onFailure(t("session.transcript.fileActionCopyFailed")),
        );
      },
    },
  ];

  return { path, groups: [primary, secondary] };
}

/** Confirmation dialog shown before opening an executable with its default OS program. */
export function FileRunConfirmDialog({
  path,
  open,
  onClose,
  onReveal,
  onRun,
}: {
  path: string;
  open: boolean;
  onClose: () => void;
  onReveal: () => void;
  onRun: () => void;
}) {
  const t = useT();
  if (!open) return null;
  const name = baseName(path);
  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent data-cadre-file-run-confirm={path}>
        <DialogHeader>
          <DialogTitle>{t("session.transcript.fileRunTitle", { name })}</DialogTitle>
          <DialogDescription>{t("session.transcript.fileRunBody", { name })}</DialogDescription>
        </DialogHeader>
        {/* The path as text, whole: the decision is about *this* file, and a name alone can be
            the same as a harmless one somewhere else. */}
        <code className="block break-all rounded bg-muted px-2 py-1 text-xs">{path}</code>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t("session.transcript.fileRunCancel")}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              onClose();
              onReveal();
            }}
          >
            {t("session.transcript.fileRunReveal")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            data-cadre-file-run-accept=""
            onClick={() => {
              onClose();
              onRun();
            }}
          >
            {t("session.transcript.fileRunConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const ACTION = cn(
  buttonVariants({ variant: "ghost", size: "icon" }),
  "h-6 w-6 text-muted-foreground hover:text-foreground [&_svg]:size-3.5",
  "aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground",
);

/**
 * The buttons. Positioning is the caller's (`className`): a link floats it above the words, a tile
 * pins it to a corner.
 *
 * `openInCadre` is optional because a tile already has its own "open" (the lightbox, the side
 * panel), and a second button that does the same thing is noise.
 */
export function FileActionsToolbar({
  path,
  native,
  openInCadre,
  onFailure,
  className,
}: {
  path: string;
  native: NativeFileActions | undefined;
  openInCadre?: (() => void) | undefined;
  /** A sentence to show the reader, or `undefined` to clear the last one. */
  onFailure?: ((message: string | undefined) => void) | undefined;
  className?: string;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const name = baseName(path);
  const report = (error: unknown) =>
    onFailure?.(
      t("session.transcript.fileOpenFailed", {
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
  const blocked = native?.unavailable;

  const reveal = () => {
    if (native === undefined || blocked !== undefined) return;
    onFailure?.(undefined);
    void native.reveal(path).catch(report);
  };
  const open = (allowExecutable: boolean) => {
    if (native === undefined || blocked !== undefined) return;
    onFailure?.(undefined);
    void native.open(path, allowExecutable).catch((error: unknown) => {
      if (!allowExecutable && isExecutableRefusal(error)) setConfirming(true);
      else report(error);
    });
  };
  const copy = () => {
    void (navigator.clipboard?.writeText(path) ?? Promise.reject(new Error("no clipboard"))).then(
      () => setCopied(true),
      () => onFailure?.(t("session.transcript.fileActionCopyFailed")),
    );
  };

  const revealLabel = blocked ?? t("session.transcript.fileActionReveal");
  const openLabel = blocked ?? t("session.transcript.fileActionOpenDefault");
  const copyLabel = copied ? t("session.transcript.fileActionCopied") : t("session.transcript.fileActionCopyPath");

  return (
    <>
      <span
        role="toolbar"
        aria-label={t("session.transcript.fileActions", { name })}
        data-cadre-file-actions={path}
        className={cn(
          "items-center gap-0.5 rounded-md border border-border bg-popover p-0.5 text-popover-foreground shadow-md",
          className,
        )}
      >
        {openInCadre ? (
          <Tooltip label={t("session.transcript.fileActionOpenInCadre")}>
            <button
              type="button"
              data-cadre-file-action="cadre"
              className={ACTION}
              aria-label={t("session.transcript.fileActionOpenInCadre")}
              onClick={openInCadre}
            >
              <PanelRight aria-hidden />
            </button>
          </Tooltip>
        ) : null}
        {native === undefined ? null : (
          <>
            <Tooltip label={revealLabel}>
              <button
                type="button"
                data-cadre-file-action="reveal"
                className={ACTION}
                aria-label={t("session.transcript.fileActionReveal")}
                aria-description={blocked}
                // `aria-disabled`, not `disabled`: a disabled button takes no hover, and the tooltip
                // saying *why* it is grey is the whole reason it is drawn at all.
                aria-disabled={blocked === undefined ? undefined : true}
                onClick={reveal}
              >
                <FolderOpen aria-hidden />
              </button>
            </Tooltip>
            <Tooltip label={openLabel}>
              <button
                type="button"
                data-cadre-file-action="open"
                className={ACTION}
                aria-label={t("session.transcript.fileActionOpenDefault")}
                aria-description={blocked}
                aria-disabled={blocked === undefined ? undefined : true}
                onClick={() => open(false)}
              >
                <ExternalLink aria-hidden />
              </button>
            </Tooltip>
          </>
        )}
        <Tooltip label={copyLabel}>
          <button
            type="button"
            data-cadre-file-action="copy"
            className={ACTION}
            aria-label={copyLabel}
            onClick={copy}
          >
            {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          </button>
        </Tooltip>
      </span>
      <FileRunConfirmDialog
        path={path}
        open={confirming}
        onClose={() => setConfirming(false)}
        onReveal={reveal}
        onRun={() => open(true)}
      />
    </>
  );
}
