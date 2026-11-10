/**
 * Files and images into a chat message, by way of the machine's own disk.
 *
 * `session.input` is a bare string on the wire and in every vendor driver behind it, so an
 * attachment cannot travel *as* an attachment without a protocol change that would still miss the
 * PTY sessions entirely. What every vendor does understand is a **path**: Claude Code and Codex
 * both read a file named in the prompt. So the bytes go up the filesystem channel the workbench
 * editor already uses (`fs.mkdir` plus the binary `FS_WRITE_CHUNK` frames behind
 * `DaemonFsClient.writeFile`), and the message carries where they landed.
 *
 * **Inside the session's working directory, not a temp directory**, and that is a load-bearing
 * choice rather than a convenience. Both agents confine their reads to the working directory by
 * default, so a path outside it buys a refusal from the agent instead of an answer; it is also the
 * only place the daemon's own authorizer is sure to allow, since the roots it grants are the
 * project's. The cost is files under somebody's checkout, which is what the `.gitignore` below is
 * for.
 *
 * The authorization falls out for free: `fs` writes need `collaborator` or `owner`
 * (`crates/cadre-fs/src/authorizer.rs`), which is exactly the set that already gets a live
 * composer - an observer's is disabled, and a disabled composer cannot attach either.
 */

import type { AttachmentAdapter, CompleteAttachment, PendingAttachment } from "@cadre/assistant-ui-base";
import { normalizePath, usesWindowsPaths, type PathStyle } from "@cadre/protocol";
import { isVideoReference, videoReferencePrompt } from "./videoReference.js";

/** Relative to the session's `cwd`. Forward slashes: the wire speaks them, the daemon normalizes. */
export const ATTACHMENT_DIR = ".cadre/attachments";

/**
 * Refused here rather than on the wire.
 *
 * The daemon's own ceiling is 64 MiB and it arrives as a failed write, after every byte has been
 * chunked across the relay. Half of it, checked against `File.size` before anything is read, costs
 * nothing and can name the file and the limit.
 */
export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;

/**
 * Can a path under this working directory be put in a message and still come back whole?
 *
 * Empty is the ordinary case - a daemon that has not reported one yet. A line break is the
 * pathological one: the staged path travels as its own line of the message text, so a `cwd`
 * carrying one would arrive as two lines, and the agent would be handed a path that stops
 * halfway. POSIX allows it in a directory name, nothing else here would notice, and the failure
 * would look like the file was never written. Spaces are fine and deliberately allowed - the
 * reader is an agent that quotes its own shell arguments, and half the home directories on
 * Windows contain one.
 *
 * Exported because both surfaces that stage attachments have to ask it: the live session's
 * composer and the new-chat composer, whose `cwd` is a folder nobody has spawned into yet.
 */
export function placeable(cwd: string): boolean {
  return cwd !== "" && !/[\r\n]/.test(cwd);
}

export type AttachmentStagingDeps = {
  machineId: string;
  /** The session's working directory, as the daemon reported it. */
  cwd: string;
  /** The machine's own answer, so the path in the message is spelled the way its shell spells it. */
  pathStyle?: PathStyle | undefined;
  /**
   * Where a refusal is said out loud.
   *
   * All three of the library's entry points - paste, drop and the paperclip - wrap `addAttachment`
   * in `try {} catch {}` and discard what they caught, and a rejected `send` surfaces as an
   * unhandled rejection somewhere above the click. So without this, a file that is too big or a
   * write the machine refused is *nothing happening*, which is indistinguishable from a feature
   * that does not work. Called with `undefined` when a later attachment is accepted, so a problem
   * the user has already dealt with stops being reported at them.
   */
  onProblem?: ((problem: string | undefined) => void) | undefined;
  makeDir: (machineId: string, path: string) => Promise<void>;
  writeFile: (
    machineId: string,
    path: string,
    bytes: Uint8Array,
    opts?: { overwrite?: boolean },
  ) => Promise<void>;
  /** Injected by tests, which need a name they can predict. */
  now?: () => Date;
  /** Injected for the same reason. See {@link randomToken} for what it is guarding.*/
  token?: () => string;
  maxBytes?: number;
};

/**
 * One adapter per session pane.
 *
 * Stateful on purpose - the staging directory is prepared once, and the counter breaks ties
 * between two files staged in the same second - so it must not be shared between panes pointing
 * at different machines.
 */
export function createStagingAttachmentAdapter(deps: AttachmentStagingDeps): AttachmentAdapter {
  const dir = normalizePath(`${deps.cwd}/${ATTACHMENT_DIR}`);
  const limit = deps.maxBytes ?? MAX_ATTACHMENT_BYTES;
  const clock = deps.now ?? (() => new Date());
  const token = (deps.token ?? randomToken)();
  let counter = 0;
  /**
   * The one-time setup, cached as a promise so two files dropped together do not both mkdir.
   *
   * Cleared on failure rather than kept, because a cached rejection would make one flaky write the
   * permanent answer for the life of the pane, and nothing would ever ask the machine again.
   */
  let prepared: Promise<void> | undefined;

  function problem(message: string): Error {
    deps.onProblem?.(message);
    return new Error(message);
  }

  function prepare(): Promise<void> {
    if (prepared === undefined) {
      prepared = (async () => {
        await deps.makeDir(deps.machineId, dir);
        /*
         * A directory that hides itself.
         *
         * Staging inside the working directory means staging inside somebody's checkout, and an
         * untracked screenshot turns up in `git status`, in a worktree's diff, and in the review
         * CADRE itself opens. `*` ignores the whole directory including this file, so the only
         * trace is a directory git never mentions.
         */
        await deps.writeFile(deps.machineId, `${dir}/.gitignore`, new TextEncoder().encode("*\n"));
      })().catch((err: unknown) => {
        prepared = undefined;
        throw err;
      });
    }
    return prepared;
  }

  return {
    // Every file, images included: the ask was images *and* files, and the distinction that
    // matters (which icon, which word) is drawn from the MIME type below rather than by refusing.
    accept: "*",

    async add({ file }): Promise<PendingAttachment> {
      if (file.size > limit) {
        throw problem(
          `${file.name} is ${mib(file.size)} MB. Attachments are limited to ${mib(limit)} MB.`,
        );
      }
      // Accepting a file retires whatever the last one was refused for. Not cleared on a successful
      // *send*, because sends run concurrently and one that finishes second would erase the failure
      // that is holding the message back.
      deps.onProblem?.(undefined);
      return {
        id: `cadre-att-${++counter}`,
        type: file.type.startsWith("image/") ? "image" : "file",
        name: file.name,
        contentType: file.type || undefined,
        file,
        // The library's own vocabulary for "nothing has happened to this yet, and the composer's
        // send is what makes it happen" - which is exactly when the upload below runs.
        status: { type: "requires-action", reason: "composer-send" },
      };
    },

    /**
     * Upload, at send time, and **the message waits on it**.
     *
     * `ComposerRuntimeCore.send` awaits these before it calls `onNew`, so a rejection here leaves
     * the message unsent with its text intact. That ordering is the whole error story: the
     * alternative is a message naming a file that is not there, which the agent then reports as
     * its own failure to read a path the user never typed.
     */
    async send(attachment: PendingAttachment): Promise<CompleteAttachment> {
      try {
        await prepare();
        const path = `${dir}/${stagedName(attachment.file, clock(), `${++counter}${token}`)}`;
        await deps.writeFile(
          deps.machineId,
          path,
          new Uint8Array(await attachment.file.arrayBuffer()),
          // Exclusive create, which the daemon performs as the kernel's own `create_new`
          // (`cadre-fs/src/manager.rs`). The token in the name is what makes a collision
          // essentially impossible; this is what makes one *loud* if it happens anyway.
          // Overwriting silently would be the worst outcome available - a message naming a
          // path that holds somebody else's bytes, which nothing downstream could detect.
          { overwrite: false },
        );
        return {
          ...attachment,
          status: { type: "complete" },
          // A text part, because that is what the transcript's `onNew` folds into the message it
          // sends. Nothing renders it as text - the composer shows a chip - it is the carrier.
          content: [{ type: "text", text: isVideoReference(attachment.file)
            ? videoReferencePrompt(attachment.file, forShell(path, deps.pathStyle, deps.cwd))
            : forShell(path, deps.pathStyle, deps.cwd) }],
        };
      } catch (err) {
        // Reported *and* rethrown. The rethrow is what keeps the message unsent; the report is the
        // only reason anyone finds out why the Send button appeared to do nothing - the rejection
        // itself reaches no one, because `ComposerRuntime.send` drops the promise the core hands
        // back, so it lands in the console as an unhandled rejection and nowhere else. Resolving
        // anyway would be quieter and worse: a message naming a file that is not there.
        deps.onProblem?.(
          `${attachment.name} could not be saved on the session's machine. ${reason(err)}`,
        );
        throw err;
      }
    },

    // Nothing is written for a pending attachment, so removing one has nothing to undo. Removal
    // after a send is not reachable: the composer clears its attachments when it sends.
    async remove(): Promise<void> {},
  };
}

/**
 * `<stamp>-<unique>-<name>`, sanitized.
 *
 * The stamp is for the human who later looks in the directory; `unique` is for the two files
 * dropped in the same second, which a stamp alone would collide. The sanitizer exists because the
 * name comes from a clipboard or a drag - it is not a path anyone typed - and it is a *whitelist*,
 * so separators, dot-dot, quotes and everything else a path parser or a shell would read as
 * structure come out as a dash rather than as a way out of the staging directory.
 */
export function stagedName(file: File, at: Date, unique: string): string {
  const cleaned = file.name.replace(/[^A-Za-z0-9._-]+/g, "-");
  const dot = cleaned.lastIndexOf(".");
  // The extension is kept whole and the *base* is truncated, because the extension is the part the
  // agent reads to decide it is looking at an image.
  const ext = dot > 0 ? cleaned.slice(dot, dot + 16) : "";
  const base = (dot > 0 ? cleaned.slice(0, dot) : cleaned).slice(0, 60).replace(/^[-.]+/, "");
  return `${stamp(at)}-${unique}-${base === "" ? "file" : base}${ext}`;
}

/**
 * Five random characters, minted once per adapter and worn by every file it stages.
 *
 * The counter alone is unique only *within* one composer. Two panes on the same session - two
 * windows, or two people - each start counting at one, and two screenshots pasted in the same
 * second then produce the same name for different bytes. The token is what separates them, and it
 * belongs to the adapter rather than to the file so that the directory still sorts by time and one
 * pane's files still read as a set.
 *
 * `crypto` where there is one, which is everywhere this runs; `Math.random` is the fallback for a
 * host that has none, and it is adequate because this is a collision guard and not a secret.
 */
function randomToken(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const source = globalThis.crypto;
  const bytes =
    source?.getRandomValues === undefined
      ? Array.from({ length: 5 }, () => Math.floor(Math.random() * 256))
      : Array.from(source.getRandomValues(new Uint8Array(5)));
  return bytes.map((byte) => alphabet[byte % alphabet.length]).join("");
}

function stamp(at: Date): string {
  const p = (v: number, width = 2): string => String(v).padStart(width, "0");
  const date = `${p(at.getFullYear(), 4)}${p(at.getMonth() + 1)}${p(at.getDate())}`;
  return `${date}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
}

/**
 * The path as the machine's own shell spells it.
 *
 * The wire takes forward slashes everywhere and the daemon normalizes, but this string is not for
 * the daemon: it goes into a prompt read by a CLI running on that machine, and a Windows user
 * reading their own transcript should see a Windows path. `usesWindowsPaths` is the one place
 * "the machine did not say" is answered, from the `cwd` rather than from this browser's platform.
 */
function forShell(path: string, style: PathStyle | undefined, cwd: string): string {
  return usesWindowsPaths(style, cwd) ? path.replace(/\//g, "\\") : path;
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function mib(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(bytes % (1024 * 1024) === 0 ? 0 : 1);
}
