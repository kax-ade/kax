import { decodeTheme, type Theme } from "../schema.js";
import quietEditorial from "./quiet-editorial.json" with { type: "json" };
import technicalPrecision from "./technical-precision.json" with { type: "json" };
import warmRefined from "./warm-refined.json" with { type: "json" };
import alayaLab from "./alaya-lab.json" with { type: "json" };

// decodeTheme throws at module load if a built-in is malformed - a fast, loud failure.
export const DEFAULT_THEME = decodeTheme(alayaLab);
export const BUILTIN_THEMES: Theme[] = [
  DEFAULT_THEME,
  decodeTheme(quietEditorial),
  decodeTheme(technicalPrecision),
  decodeTheme(warmRefined),
];
