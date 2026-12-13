import type { ParseKeys } from "i18next";

// Shared transcript code needs the key type without browser locale detection.
export type MessageKey = ParseKeys<"translation">;
