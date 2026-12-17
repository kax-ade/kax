import { effect, keymap, signal, Text, View, type ViewRef } from "nsh";
import { Button, Menu, MenuItem, Switch } from "nsh/base";
import { NOTIFICATION_MODES, type NotificationMode } from "../../../packages/client/src/notifications/mode";
import { STALL_MINUTES_OPTIONS } from "../../../packages/client/src/components/transcript/stallTiming";
import { notificationPermissionLabels, settingsLabels } from "../locale";
import type { KaxStore } from "../store";
import { Icon, MenuCheck } from "../ui/icons";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS } from "../ui/tokens";

const labels={off:"modeOff",background:"modeBackground",always:"modeAlways"} as const;
const muted="text-xs text-muted-foreground";
const label="text-xs text-foreground font-medium";

export function NotificationSettings(props:{store:KaxStore}) {
  const store=props.store;
  const t=()=>settingsLabels(store.settings().locale).notifications;
  const mode=()=>store.settings().notificationMode;
  const permission=()=>notificationPermissionLabels(store.settings().locale);
  const refs:Partial<Record<NotificationMode,ViewRef>>={};
  const focused=signal(false);
  function choose(next:NotificationMode) {
    if(next!==mode()) {
      store.updateSettings({notificationMode:next});
    }
    if(next!=="off" && store.notificationPermission()==="default")void store.requestNotificationPermission();
    refs[next]?.focus();
  }
  effect(()=>{
    if(!focused())return;
    const move=(n:number)=>choose(NOTIFICATION_MODES[(NOTIFICATION_MODES.indexOf(mode())+n+3)%3]);
    return keymap.bind({up:()=>move(-1),left:()=>move(-1),right:()=>move(1),down:()=>move(1),
      home:()=>choose("off"),end:()=>choose("always")},{when:"notEditing",forFocus:true});
  });
  const stallLabel=(minutes:number)=>minutes===0?t().stallOff:t().stallAfter.replace("{{minutes}}",String(minutes));
  return <View class="gap-4">
    <Text class={muted}>{t().lead}</Text>
    <View role="radiogroup" accessibilityLabel={t().mode} class="gap-2"
      onFocusIn={()=>focused.set(true)} onFocusOut={()=>focused.set(false)}>
      <Text class={label}>{t().mode}</Text>
      {NOTIFICATION_MODES.map(v=><Button testID={"settings-notify-"+v}
        ref={node=>{refs[v]=node;}} role="radio" focusable={v===mode()} accessibilityState={{checked:v===mode()}}
        accessibilityLabel={t()[labels[v]]} accessibilityDescription={t()[`${labels[v]}Hint`]}
        class="flex-row items-start gap-2 py-1" onPress={()=>choose(v)}>
        <View class="size-4 rounded-full border border-input justify-center items-center">
          {v===mode()?<View class="size-2.5 rounded-full bg-primary"/>:null}
        </View>
        <View class="flex-1 gap-1">
          <Text class={label}>{t()[labels[v]]}</Text>
          <Text class={muted}>{t()[`${labels[v]}Hint`]}</Text>
        </View>
      </Button>)}
    </View>
    {mode()==="off" || store.notificationPermission()==="granted"?null:store.notificationPermission()==="default"?
      <Button testID="settings-request-notif-btn" class="self-start rounded-md px-3 py-1.5 bg-accent hover:bg-row-selected"
        onPress={()=>void store.requestNotificationPermission()}>
        <Text class={label}>{permission().request}</Text>
      </Button>:<Text accessibilityLiveRegion="polite" class="text-xs text-destructive">
        {store.notificationPermission()==="denied"?permission().denied:permission().unavailable}
      </Text>}
    <View class="gap-1">
      <Text class={label}>{t().stall}</Text>
      <Menu placement="bottom" align="start" popupClass={"w-48 "+MENU_POPUP_CLASS}
        trigger={<Button testID="settings-stall-minutes" class="w-48 px-2 py-1 rounded-md bg-accent flex-row justify-between items-center"
          accessibilityLabel={t().stall} accessibilityDescription={t().stallHint}>
          <Text class="text-xs text-foreground">{stallLabel(store.settings().stallMinutes)}</Text>
          <Icon name="chevronDown" size={12}/>
        </Button>}>
        {STALL_MINUTES_OPTIONS.map(minutes=><MenuItem testID={"stall-after-"+minutes} class={MENU_ITEM_CLASS}
          onSelect={()=>store.updateSettings({stallMinutes:minutes})}>
          <MenuCheck selected={store.settings().stallMinutes===minutes}/>
          <Text class="text-xs text-foreground">{stallLabel(minutes)}</Text>
        </MenuItem>)}
      </Menu>
      <Text class={muted}>{t().stallHint}</Text>
    </View>
    <View class="flex-row items-start gap-2">
      <Switch testID="settings-notify-background-tasks" accessibilityLabel={t().backgroundTasks}
        accessibilityDescription={t().backgroundTasksHint} checked={store.settings().notifyBackgroundTasks}
        trackClass="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
        thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
        onChange={e=>store.updateSettings({notifyBackgroundTasks:e.checked})}/>
      <View class="flex-1 gap-1">
        <Text class={label}>{t().backgroundTasks}</Text>
        <Text class={muted}>{t().backgroundTasksHint}</Text>
      </View>
    </View>
    <Text class={muted}>{t().systemHint+" "+t().perDevice}</Text>
  </View>;
}
