import type { Mode } from "./resolve.js";

export function applyTheme(
  vars: Record<string, string>,
  mode: Mode,
  root: HTMLElement = document.documentElement,
): void {
  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value);
  }
  root.dataset.mode = mode;
  root.classList.toggle("dark", mode === "dark");
}
