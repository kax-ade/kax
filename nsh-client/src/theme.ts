import { colorScheme, computed, setTheme, signal, type Theme as NativeTheme } from "nsh";
import { LocalDaemon } from "kax-native";
import { displayFamily, family, monoFamily } from "./fonts";
import type { FontSelection } from "../../packages/client/src/theme/fonts";
import type { Theme } from "../../packages/client/src/theme/schema";
import { BUILTIN_THEMES, DEFAULT_THEME } from "../../packages/client/src/theme/builtins/index";
import { loadUserThemes, mergeThemes } from "../../packages/client/src/theme/load";
import { pluginThemeId, pluginThemeOf } from "../../packages/client/src/theme/pluginTheme";
import { resolveTheme } from "../../packages/client/src/theme/resolve";
import { parseColor, toHex } from "../../packages/client/src/theme/contrast";
import type { AppSettings } from "./types";

type Contribution=Parameters<typeof pluginThemeOf>[1];
type ThemePlugin={id:string;contributions:Contribution[]};
const manifests:ThemePlugin[]=JSON.parse(LocalDaemon.bundledThemes());
const bundled=manifests.flatMap(m=>m.contributions.flatMap(c=>{
  if(c.kind!=="theme")return [];
  const theme=pluginThemeOf(m.id,c);
  return theme?[theme]:[];
}));

export function createPalette(settings:()=>AppSettings) {
  const user=signal<Theme[]>([]);
  const available=computed(()=>{
    const {installedPlugins,disabledAppPlugins}=settings();
    const enabled=bundled.filter(t=>!!t.author && installedPlugins?.includes(t.author) && !disabledAppPlugins?.includes(t.author));
    // A user export with the same id is a local theme from the next launch.
    // Match the desktop's first-match lookup without duplicate menu entries.
    const seen=new Set<string>();
    return mergeThemes(BUILTIN_THEMES,[...user(),...enabled]).filter(t=>{
      if(seen.has(t.id))return false;
      seen.add(t.id);
      return true;
    });
  });
  let last=DEFAULT_THEME;
  const active=computed(()=>{
    const selected=available().find(t=>t.id===settings().themePreset);
    if(selected)last=selected;
    else if(settings().installedPlugins!==undefined || (last.author && settings().disabledAppPlugins?.includes(last.author)))last=DEFAULT_THEME;
    return last;
  });
  function offered(plugin:string,contribution:string){
    if(!settings().installedPlugins?.includes(plugin) || settings().disabledAppPlugins?.includes(plugin))return;
    const id=pluginThemeId(contribution);
    const first=available().find(t=>t.id===id);
    return first?.author===plugin?bundled.find(t=>t.id===id && t.author===plugin):undefined;
  }
  async function load(read=()=>LocalDaemon.userThemes()){
    user.set(await loadUserThemes({async listJsonFiles(){
      const rows:[string,string][]=JSON.parse(await read());
      return rows.map(([name,contents])=>({name,contents}));
    }}));
  }
  const pop=computed(()=>{
    const theme=active();
    const {borderWidth,popShadow,keepShadows}=theme.surface??{};
    if(!popShadow && !borderWidth)return {};
    const border=theme[colorScheme()].border;
    const px=(v:string)=>parseFloat(v)*(v.endsWith("rem")?16:1);
    const offset=popShadow?px(popShadow):0;
    return {
      ...(borderWidth?{borderWidth:Math.min(1,px(borderWidth)),borderColor:border}:{}),
      ...(popShadow || !keepShadows?{boxShadow:offset+"px "+offset+"px 0 0 "+border}:{}),
    };
  });
  return {available,active,offered,load,pop};
}

// Native color tokens do not evaluate CSS var() or color-mix().
function colors(theme:Theme,mode:"light"|"dark"){
  const tokens=resolveTheme(theme,mode);
  const fg=parseColor(tokens["--foreground"]);
  const wash=(a:number)=>fg?toHex({...fg,a}):tokens["--accent"];
  const result:Record<string,string>={};
  for(const [name,color] of Object.entries(tokens)){
    if(name==="--ring-style" || color.startsWith("color-mix(") || color.includes("var("))continue;
    result[name.replace(/^--(color-)?/,"")]=color;
  }
  return {...result,divider:wash(mode==="dark"?.05:.06),
    "row-hover":result["row-hover"]??wash(.08),"row-selected":result["row-selected"]??wash(.16),
    sidebar:result.card,"sidebar-foreground":result.foreground,"sidebar-accent":result.accent,
    "sidebar-accent-foreground":result.foreground,"sidebar-border":result.border};
}

export function applyKaxTheme(preset:Theme,fonts:FontSelection) {
  const mono=family(fonts,"mono");
  const display=family(fonts,"display");
  monoFamily.set(mono);
  displayFamily.set(display);
  const withFonts: NativeTheme = {
    cssVars: {
      light: colors(preset,"light"),
      dark: colors(preset,"dark"),
      theme: {
        radius:preset.radius,
        "font-sans": family(fonts,"body"),
        "font-mono": mono,
        "font-display": display,
      },
    },
  };
  setTheme(withFonts);
}
