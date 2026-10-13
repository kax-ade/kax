export interface FontSelection {
  display: string;
  body: string;
  mono: string;
}

export const AVAILABLE_FONTS: { display: string[]; body: string[]; mono: string[] } = {
  display: ["Fraunces", "Instrument Serif", "Schibsted Grotesk", "Hanken Grotesk", "Figtree", "Space Grotesk", "Geologica"],
  body: ["Hanken Grotesk", "Figtree", "Schibsted Grotesk", "Fraunces", "Space Grotesk", "Geologica"],
  mono: ["JetBrains Mono", "Space Mono"],
};

export const DEFAULT_FONTS: FontSelection = {
  display: "Geologica",
  body: "Geologica",
  mono: "JetBrains Mono",
};

export function resolveFonts(fonts: FontSelection): Record<string, string> {
  return {
    "--font-display": fonts.display,
    "--font-body": fonts.body,
    "--font-mono": fonts.mono,
  };
}
