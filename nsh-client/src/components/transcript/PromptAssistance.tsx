import { effect, keymap, Scroll, signal, Text, View } from "nsh";
import { keyLabel, shortcut } from "../../keybindings";
import { Button, Tooltip } from "nsh/base";
import { Input } from "../../ui/Input";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { providerLabel } from "../../ui/ProviderIcon";
import { COMPOSER_ICON_BTN, TOOLTIP_CLASS } from "../../ui/tokens";

const l=session.planReview;
const e=session.enhance;
const action="px-2 py-1 rounded border border-border hover:bg-accent disabled:opacity-50";

export function AssistanceActions(props:{store:KaxStore}) {
  const store=props.store;
  const a=store.assistance;
  a.watch();
  const running=()=>!!a.job() && !a.job()?.attempt;
  const empty=()=>!(store.draftMode()?store.draftText():store.composerDraft()).trim();
  const title=()=>running()?e.cancel:e.action.replace("{{shortcut}}",keyLabel(store.settings(),"enhancePrompt"));
  function enhance() {
    if (running()) a.cancel();
    else if (!a.armed() && !empty() && a.offered()) a.enhance();
  }
  effect(()=>{
    if ((!a.offered() && !running()) || store.machineSettingsTarget() || store.settingsOpen()) return;
    return keymap.bind(shortcut(store.settings(),"enhancePrompt"),enhance,{when:"always",overFocused:true});
  });
  return <>
    {a.original()?<Button class={COMPOSER_ICON_BTN} testID="enhance-undo" accessibilityLabel={e.undoAria}
      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{e.undo}</Text></Tooltip>}
      onPress={a.undo}><Icon name="refresh" size={14}/></Button>:null}
    {a.offered() || running()?<Button testID="enhance-prompt" class={COMPOSER_ICON_BTN}
      accessibilityLabel={running()?e.cancelAria:e.actionAria}
      disabled={!running() && (a.armed() || empty())} onPress={enhance}
      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{title()}</Text></Tooltip>}>
      <Icon name={running()?"stop":"sparkles"} size={14}/>
    </Button>:null}
    <Button class={COMPOSER_ICON_BTN+(a.armed()?" bg-accent":"")} testID="plan-review"
      selected={a.armed()} disabled={running()} onPress={a.toggle} accessibilityLabel={l.toggle}
      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{a.unavailable()||l.toggleHint}</Text></Tooltip>}>
      <Icon name="lightbulb" size={14} tone={a.armed()?"foreground":"muted"}/>
    </Button>
  </>;
}

export function AssistanceCard(props:{store:KaxStore;send:(text:string)=>void}) {
  const a=props.store.assistance;
  const feedback=signal("");
  const revising=signal(false);
  const settings=()=>a.current()?.settings;
  const scope=()=>l.scope.replace("{{provider}}",providerLabel(settings()?.vendor || "claude"))
    .replace("{{model}}",settings()?.model || l.defaultModel);
  effect(()=>{if (!a.review()) {revising.set(false);feedback.set("");}});
  return <View>
    {a.armed() && (a.review() || a.retry() || a.job()?.attempt)?<View testID="plan-card"
      class="mx-3 mt-2 rounded-lg border border-border bg-background p-3 gap-2">
      <Text class="text-sm text-foreground font-medium">{l.title}</Text>
      <Text class="text-xs text-muted-foreground">{scope()}</Text>
      {a.job()?.attempt?<Text class="text-xs text-muted-foreground">{l.planning}</Text>:null}
      {a.review()?<Scroll class="max-h-40">
        <View selectable><Text class="text-sm text-foreground">{a.review()?.plan}</Text></View>
      </Scroll>:null}
      {revising()?<Input testID="plan-feedback" autoFocus multiline class="rounded border border-border p-2 text-xs text-foreground"
        value={feedback()} placeholder={l.revisionLabel} onChange={v=>feedback.set(v.value)}/>:null}
      <View class="flex-row flex-wrap gap-2">
        {a.review()?<>
          <Button class={action} testID="plan-approve" disabled={revising()} onPress={()=>a.approve(props.send)}>
            <Text class="text-xs text-foreground">{l.approve}</Text>
          </Button>
          {revising()?<Button class={action} testID="plan-revise-submit" disabled={!feedback().trim()} onPress={()=>a.revise(feedback())}>
            <Text class="text-xs text-foreground">{l.requestRevision}</Text>
          </Button>:<Button class={action} testID="plan-revise" onPress={()=>revising.set(true)}>
            <Text class="text-xs text-foreground">{l.revise}</Text>
          </Button>}
        </>:null}
        {a.retry()?<Button class={action} onPress={()=>a.intercept()}><Text class="text-xs text-foreground">{l.retry}</Text></Button>:null}
        <Button testID="plan-cancel" class={action} onPress={a.cancel}><Text class="text-xs text-foreground">{l.cancel}</Text></Button>
      </View>
    </View>:null}
    {a.notice() || (a.job() && !a.armed())?<Text class="px-3 pt-2 text-xs text-muted-foreground">{a.notice() || e.running}</Text>:null}
  </View>;
}
