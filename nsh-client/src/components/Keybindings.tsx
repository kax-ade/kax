import { effect, keymap, localeSettings, platform, signal, Text, View, type ViewRef } from "nsh";
import { resolveLocale } from "../../../packages/client/src/i18n/locale";
import { Button } from "nsh/base";
import { settingsLabels } from "../locale";
import { actions, bindings, defaults, keyLabel, safeBinding, type Action } from "../keybindings";
import type { KaxStore } from "../store";

export function Keybindings(props:{store:KaxStore}) {
  const store=props.store;
  const t=()=>settingsLabels(store.settings().locale).keybindings;
  const conflicts=()=>({
    en:{reserved:"This shortcut is reserved.",duplicate:"This shortcut is already in use."},
    ja:{reserved:"このショートカットは予約されています。",duplicate:"このショートカットは既に使用されています。"},
    "zh-CN":{reserved:"该快捷键已被保留。",duplicate:"该快捷键已被占用。"},
  })[resolveLocale(store.settings().locale,localeSettings().languages)];
  const listening=signal<Action|null>(null);
  const error=signal("");
  const stop=()=>{listening.set(null);error.set("");};
  // Shortcuts and menu accelerators take precedence over raw key events.
  // Install a temporary keymap only for the duration of capture.
  effect(()=>{
    const action=listening();
    if (!action) return;
    const map:Record<string,()=>void>={escape:stop};
    const keys=[..."abcdefghijklmnopqrstuvwxyz0123456789.,/;[]=-'\\","left","right","up","down","home","end",
      "space","backspace","delete","pageup","pagedown","insert","enter","tab",...Array.from({length:24},(_,i)=>"f"+(i+1))];
    const apple=platform.os==="macos";
    const reserved=apple?["cmd+q","cmd+h","cmd+m","cmd+ctrl+f"]:["ctrl+q","alt+f4","f11"];
    const take=(combo:string)=>{
      if (!safeBinding(combo)) {
        error.set(/^(shift\+)?(.[^+]?|space)$/.test(combo)?t().rejection:conflicts().reserved);
        return;
      }
      const next=bindings({...defaults,...store.settings().keybindings,[action]:combo});
      if(next[action]!==combo || actions.some(k=>k!==action && next[k] !== (store.settings().keybindings?.[k]??defaults[k]))) {
        error.set(conflicts().duplicate);
        return;
      }
      store.updateSettings({keybindings:next});
      stop();
    };
    for (const mod of apple?["","ctrl+","cmd+"]:["","ctrl+"]) for(const alt of ["","alt+"])
      for(const shift of ["","shift+"]) for(const key of keys) {
        const combo=mod+alt+shift+key;
        if(!reserved.includes(combo)) map[combo]=()=>take(combo);
      }
    const options={when:"always",forFocus:true} as const;
    try {return keymap.bind(map,options);}
    catch {
      // Platforms may reserve additional keys. Retain all the legal ones.
      const release:(()=>void)[]=[];
      for (const [key,handler] of Object.entries(map)) {
        try {release.push(keymap.bind(key,handler,options));}
        catch { /* The host owns this shortcut. */ }
      }
      return ()=>release.forEach(off=>off());
    }
  });
  return <View class="gap-2">
    {actions.map(action=>{
      let node:ViewRef|null=null;
      const active=()=>listening()===action;
      const label=()=>keyLabel(store.settings(),action);
      return <View class="gap-1">
        <View class="flex-row items-center gap-2">
          <Text class="text-xs text-muted-foreground flex-1">{t()[action]}</Text>
          <View role="button" testID={"bind-"+action} focusable ref={ref=>{node=ref;}}
            class="min-w-[120px] px-2 h-8 rounded border border-border hover:bg-accent focus-visible:bg-accent justify-center items-center"
            accessibilityLabel={(active()?t().listeningAria:t().rebindAria).replace("{{label}}",t()[action]).replace("{{combo}}",label())}
            onPress={()=>{stop();listening.set(action);node?.focus();}}
            onBlur={()=>{if(active()) stop();}} captureKeys={active()?"all":"none"}
            >
            <Text class="text-xs font-mono text-foreground">{active()?t().pressKeys:label()}</Text>
          </View>
        </View>
        {active() && error()?<Text role="alert" class="text-xs text-destructive">{error()}</Text>:null}
      </View>;
    })}
    <Button testID="bindings-reset" style={store.palette.pop()} class="self-start px-3 py-2 rounded hover:bg-accent" onPress={()=>{stop();store.updateSettings({keybindings:defaults});}}>
      <Text class="text-xs text-foreground">{t().resetDefaults}</Text>
    </Button>
  </View>;
}
