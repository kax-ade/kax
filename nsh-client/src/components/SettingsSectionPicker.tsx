import { signal, Text, View } from "nsh";
import { Button, Menu, MenuItem } from "nsh/base";
import { Icon, MenuCheck } from "../ui/icons";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS } from "../ui/tokens";

// Same breakpoint as Tauri's .settings-frame container query, measured on
// the actual frame so borders and window resizing are accounted for.
export function settingsFrame() {
  const compact = signal(false);
  return {compact, measure(width:number) { compact.set(width > 0 && width <= 576); }};
}

export function SettingsSectionPicker(props:{
  id:string;
  label:string;
  value:string;
  disabled?:boolean;
  choices:{id:string;label:string;select:()=>void}[];
}) {
  const selected = () => props.choices.find(c=>c.id===props.value)?.label ?? "";
  return <View class="flex-1 min-w-0">
    <Menu popupClass={MENU_POPUP_CLASS}
      trigger={<Button testID={props.id+"-section-picker"} disabled={props.disabled} accessibilityLabel={props.label+": "+selected()}
        class="w-full h-8 rounded-md border border-border px-2 flex-row items-center gap-2 hover:bg-accent">
        <Text class="text-sm text-foreground truncate flex-1">{selected()}</Text>
        <Icon name="chevronDown" size={14} tone="muted"/>
      </Button>}>
      {props.choices.map(c=><MenuItem testID={props.id+"-nav-"+c.id} class={MENU_ITEM_CLASS} disabled={props.disabled}
        onSelect={()=>{if (!props.disabled) c.select();}}>
        <MenuCheck selected={props.value===c.id}/>
        <Text class="text-xs text-popover-foreground">{c.label}</Text>
      </MenuItem>)}
    </Menu>
  </View>;
}
