/** The run of text the caret is inside, in UTF-16 code units. */
export interface TypeaheadRun {
  /** Index of the trigger character — or, on a later stage, of the run that stage replaces. */
  readonly start: number;
  /** What has been typed after it. */
  readonly query: string;
  /**
   * Which part of a two-stage trigger the caret is in. Absent means the only stage there is — the
   * `@` menu has one — and the `/` menu reads `"argument"` to offer a command's arguments instead
   * of its names. See `slashQuery.ts`.
   */
  readonly stage?: "name" | "argument";
  /** The command whose argument is being typed, when `stage` is `"argument"`. */
  readonly command?: string;
}

/** A textarea edit: the whole new value, and where the caret should land in it. */
export interface TypeaheadEdit {
  readonly text: string;
  readonly caret: number;
}
