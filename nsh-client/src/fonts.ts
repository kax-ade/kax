import { signal } from "nsh";
import { AVAILABLE_FONTS, DEFAULT_FONTS, type FontSelection } from "../../packages/client/src/theme/fonts";

// WOFF2 imports register each cut in the native renderer, including offline.
import Fraunces400 from "./assets/fonts/fraunces-400.woff2";
import Fraunces600 from "./assets/fonts/fraunces-600.woff2";
import InstrumentSerif400 from "./assets/fonts/instrument-serif-400.woff2";
import SchibstedGrotesk400 from "./assets/fonts/schibsted-grotesk-400.woff2";
import SchibstedGrotesk500 from "./assets/fonts/schibsted-grotesk-500.woff2";
import SchibstedGrotesk700 from "./assets/fonts/schibsted-grotesk-700.woff2";
import HankenGrotesk400 from "./assets/fonts/hanken-grotesk-400.woff2";
import HankenGrotesk500 from "./assets/fonts/hanken-grotesk-500.woff2";
import HankenGrotesk600 from "./assets/fonts/hanken-grotesk-600.woff2";
import Figtree400 from "./assets/fonts/figtree-400.woff2";
import Figtree500 from "./assets/fonts/figtree-500.woff2";
import Figtree600 from "./assets/fonts/figtree-600.woff2";
import SpaceGrotesk400 from "./assets/fonts/space-grotesk-400.woff2";
import SpaceGrotesk500 from "./assets/fonts/space-grotesk-500.woff2";
import SpaceGrotesk600 from "./assets/fonts/space-grotesk-600.woff2";
import SpaceGrotesk700 from "./assets/fonts/space-grotesk-700.woff2";
import Geologicalatin from "./assets/fonts/geologica-latin.woff2";
import JetBrainsMono400 from "./assets/fonts/jetbrains-mono-400.woff2";
import JetBrainsMono500 from "./assets/fonts/jetbrains-mono-500.woff2";
import SpaceMono400 from "./assets/fonts/space-mono-400.woff2";
import SpaceMono700 from "./assets/fonts/space-mono-700.woff2";

const faces=new Map<string,string[]>([
  // DirectWrite adds the non-elidable WONK axis label to the family name.
  ["Fraunces",[Fraunces400, Fraunces600, "Fraunces NonWonky"]],
  ["Instrument Serif",[InstrumentSerif400]],
  ["Schibsted Grotesk",[SchibstedGrotesk400, SchibstedGrotesk500, SchibstedGrotesk700]],
  ["Hanken Grotesk",[HankenGrotesk400, HankenGrotesk500, HankenGrotesk600]],
  ["Figtree",[Figtree400, Figtree500, Figtree600]],
  ["Space Grotesk",[SpaceGrotesk400, SpaceGrotesk500, SpaceGrotesk600, SpaceGrotesk700]],
  ["Geologica",[Geologicalatin]],
  ["JetBrains Mono",[JetBrainsMono400, JetBrainsMono500]],
  ["Space Mono",[SpaceMono400, SpaceMono700]],
]);

export function readFonts(value:Partial<FontSelection>|undefined):FontSelection {
  const read=(role:keyof FontSelection)=>{
    const name=value?.[role];
    return name && AVAILABLE_FONTS[role].includes(name) && faces.has(name)?name:DEFAULT_FONTS[role];
  };
  return {display:read("display"),body:read("body"),mono:read("mono")};
}

export function family(fonts:FontSelection,role:keyof FontSelection) {
  const fallback=role==="mono"?"monospace":"system-ui, sans-serif";
  const names=faces.get(fonts[role])??faces.get(DEFAULT_FONTS[role])!;
  return [...new Set(names),fallback].join(", ");
}

// Some native controls take a font family directly instead of a theme token.
export const monoFamily=signal(family(DEFAULT_FONTS,"mono"));
export const displayFamily=signal(family(DEFAULT_FONTS,"display"));
