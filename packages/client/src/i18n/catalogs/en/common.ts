/**
 * common strings. Key scheme: `common.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 */
export const common = {
  contextMenu: {
    label: "Context menu",
    copy: "Copy",
    paste: "Paste",
    selectAll: "Select All",
    openTab: "Open in new tab",
    openExplorer: "Open in Explorer",
    addToChat: "Add to chat",
    download: "Download",
    failed: "Could not complete: {{action}}",
  },
  attribution: {
    /**
     * A decider whose identity is only what their local connection claimed (#893): the daemon
     * records `origin: "local"` on the approval or answer. `{{name}}` is that claimed name.
     */
    localUnverified: "{{name}} (local, unverified)",
  },
  /**
   * The window buttons the frameless window draws on Windows and Linux (frameless design,
   * 2026-10-27): tooltips and accessible names. macOS draws its own and needs none.
   */
  window: {
    minimize: "Minimize",
    maximize: "Maximize",
    restore: "Restore",
    close: "Close",
  },
};
