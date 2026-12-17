/** Shared by the wire schema and clients that plan searches without a schema runtime. */
export const SEARCH_AUTHORS = ["user", "agent", "tool", "system"] as const;
export const SEARCH_HAS = ["code", "file", "link", "tool", "error"] as const;
export const SEARCH_LIMIT_MAX = 200;
export const SEARCH_LIMIT_DEFAULT = 50;
