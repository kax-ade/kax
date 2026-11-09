/** Vite's `?raw` suffix: the file's contents as a string, inlined at build time. */
declare module "*?raw" {
  const text: string;
  export default text;
}

declare module "*?inline" { const text: string; export default text; }
