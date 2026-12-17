import { cleanup, keymap, platform } from "nsh";
import type { KaxStore } from "./store";
import type { AppSettings } from "./types";

// Release on unmount too: NSH does not dispatch focus-out for a removed view.
export function holdWorkspaceShortcuts(store:KaxStore) {
  store.workspaceShortcutHolds.update(n=>n+1);
  return ()=>store.workspaceShortcutHolds.update(n=>n-1);
}

export function terminalFocus(store:KaxStore) {
  let release:(()=>void)|undefined;
  const onFocusOut=()=>{release?.();release=undefined;};
  cleanup(onFocusOut);
  return {onFocusIn:()=>{release??=holdWorkspaceShortcuts(store);},onFocusOut};
}

export function workspaceShortcutsBlocked(store:KaxStore) {
  return !!(store.workspaceShortcutHolds() || store.setupOpen() || store.settingsOpen() || store.machineSettingsTarget() || store.commandPaletteOpen() ||
    store.projectDialog() || store.workspaceDialog() || store.pluginsOpen() || store.branch.intent());
}

export const defaults={
  navBack:"alt+left",navForward:"alt+right",openSearch:"ctrl+shift+f",closeSession:"mod+w",
  toggleSidebar:"mod+b",toggleRailAutoHide:"mod+alt+b",enhancePrompt:"mod+shift+e",
};
export type Action=keyof typeof defaults;
export const actions=Object.keys(defaults) as Action[];
export const shortcut=(settings:AppSettings,action:Action)=>settings.keybindings?.[action]??defaults[action];
export const keyLabel=(settings:AppSettings,action:Action)=>keymap.label(shortcut(settings,action));
const canonical=(chord:string)=>chord.replace(/^mod\+/,platform.os==="macos"?"cmd+":"ctrl+");
const reserved=["mod+k","mod+n","mod+,","mod+shift+p","mod+j","mod+g","mod+\\","mod+s","mod+r",
  "mod+c","mod+x","mod+v","mod+z","mod+a","mod+shift+z","mod+enter","alt+f4","ctrl+q","f11","cmd+q","cmd+h","cmd+m"].map(canonical);

export function safeBinding(chord:unknown):chord is string {
  if(typeof chord!=="string" || !/^(?:(?:mod|cmd|ctrl)\+)?(?:alt\+)?(?:shift\+)?(?:[a-z0-9]|[.,/;[\]=\-'\\]|f(?:[1-9]|1\d|2[0-4])|left|right|up|down|home|end|space|backspace|delete|pageup|pagedown|insert|enter|tab)$/.test(chord)) return false;
  if (!/^(?:(?:mod|cmd|ctrl|alt)\+|f\d+$)/.test(chord) || reserved.includes(canonical(chord))) return false;
  try {keymap.label(chord);return true;} catch {return false;}
}

export function bindings(raw:AppSettings["keybindings"]) {
  const result={...defaults};
  for (const action of actions) {
    const value=raw?.[action];
    if(safeBinding(value)) result[action]=value;
  }
  // Validate the entire mapping, including swaps. A restored default can
  // itself collide with a custom shortcut, so resolve until stable.
  for (let pass=0;pass<actions.length;pass++) {
    const duplicates=actions.filter(action=>result[action]!==defaults[action] &&
      actions.some(k=>k!==action && canonical(result[k])===canonical(result[action])));
    if (!duplicates.length) break;
    for (const action of duplicates) result[action]=defaults[action];
  }
  return result;
}
