/**
 * The global search pane's identity, in a module with no workbench import.
 *
 * Separate from `searchPane.tsx` for the same reason `previewColumn.ts` is separate from
 * `previewPane.tsx`: `buddyLayout.workbench.ts` has to recognize this editor by type id, and a
 * `.tsx` that pulls in `monaco-vscode-views-service-override` cannot be imported by a pure module
 * or by a jsdom test.
 */

/** The pane's editor type id. `describe()` in `buddyLayout.workbench.ts` reads it. */
export const SEARCH_PANE_TYPE_ID = "cadre.globalSearch";

/**
 * The pane's resource - **identity, not storage**, the rule `SESSION_SCHEME` states.
 *
 * Nothing resolves it. `cadre-search:` has no file system provider, so a stray attempt to read it
 * fails loudly rather than quietly opening some file.
 */
export const SEARCH_PANE_RESOURCE = "cadre-search:/global";
