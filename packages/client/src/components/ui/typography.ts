/**
 * The two label recipes the app uses above a group of things.
 *
 * They were written out by hand at every call site, and the hand-written copies had drifted into
 * thirteen spellings: `tracking-wide` beside `tracking-wider`, `font-medium` beside `font-semibold`
 * beside `font-bold` beside nothing at all, at 10px in one list and 12px in the next. A reader sees
 * that as "these headings are different kinds of thing", which they are not. See
 * docs/design-system.md.
 *
 * Both are strings, like `FOCUS_RING`, so a call site composes them with its own layout classes and
 * Tailwind's extractor still sees every utility (it scans `.ts` as well as `.tsx`).
 */

/**
 * A small caps label over a group of rows *inside* something: a menu section, a sidebar group, a
 * facet list, a detected-folder group. The quieter of the two.
 */
export const EYEBROW = "text-2xs font-medium uppercase tracking-wide text-muted-foreground";

/**
 * The heading of a section of a page: a settings section, the chat list's machine and project
 * headings. One step up from {@link EYEBROW} in size and weight, because it heads a whole region
 * rather than a handful of rows.
 *
 * **Bold, not semibold**, and that is inherited from the sidebar: `MachineSection` settled on
 * `text-xs font-bold` so the heading that owns a block of `text-xs` rows outranks them by weight
 * alone, without either growing. A settings section heads its rows in the same way, so it gets the
 * same answer rather than a second, slightly quieter one.
 */
export const SECTION_LABEL = "text-xs font-bold uppercase tracking-wide text-muted-foreground";

/**
 * The title of a workspace page: Plugins, Archived, Members, the local home. They had four sizes
 * between them - `text-4xl` on the store, `text-sm` on members - so moving from one page to the next
 * changed the page's voice. One recipe, the one the local home already used: the display face, one
 * step above body text, which is also what a dialog title is.
 */
export const PAGE_TITLE = "font-display text-lg font-semibold tracking-tight";
