import geologicaFamily from "./assets/fonts/geologica-latin.woff2";
import jetbrainsMonoFamily from "./assets/fonts/jetbrains-mono-400.woff2";
import jetbrainsMonoMediumFamily from "./assets/fonts/jetbrains-mono-500.woff2";

/**
 * Bundled Kax typography mirrored 1:1 from `packages/client/src/styles.css`:
 * - Body / Display: Geologica
 * - Code / Mono: JetBrains Mono
 *
 * Importing `.woff2` assets registers the faces natively in `nsh` before first paint.
 */
export const FONT_SANS = `${geologicaFamily}, system-ui, sans-serif`;
export const FONT_MONO = `${jetbrainsMonoFamily}, ${jetbrainsMonoMediumFamily}, monospace`;
