import { Text, View, windowSize } from "nsh";
import { Button, Menu, MenuItem, Tooltip } from "nsh/base";
import { PERMISSION_MODES, permissionModeSupported } from "../../../../packages/protocol/src/binding";
import { providerLabel } from "../../../../packages/protocol/src/providers";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { spawn } from "../../../../packages/client/src/i18n/catalogs/en/spawn";
import type { KaxStore } from "../../store";
import type { PermissionModeName } from "../../types";
import { Icon, MenuCheck } from "../../ui/icons";
import { COMPOSER_PILL, MENU_ITEM_CLASS, MENU_POPUP_CLASS, TOOLTIP_CLASS } from "../../ui/tokens";

const t = session.permissions;
export function ApprovalPicker(props:{store:KaxStore;draft?:boolean}) {
  const store = props.store;
  const id = props.draft ? "draft-permission" : "composer-permission";
  const vendor = () => props.draft ? store.spawnVendor() : store.activeSession()?.vendor;
  const current = () => props.draft ? store.draftPermissionMode() : store.activeSession()?.permissionMode ?? "ask";
  const known = () => PERMISSION_MODES.find(mode=>mode===current());
  const label = () => known() ? t[known()!] : t.unknown.replace("{{mode}}",()=>current());
  const blocked = () => props.draft ? store.spawning() : !!store.composerBlock();
  const tip = () => props.draft ? spawn.draft.changePermissionsTooltip :
    store.composerBlock() || (current()==="bypass" ? t.bypassWhy : current()==="auto" ? t.autoWhy :
    known() ? "" : t.unknownDetail);
  function supported(mode:PermissionModeName) {
    const name = vendor();
    if (!name) return true;
    if (name!=="claude" && name!=="codex" && name!=="gemini") return mode==="ask";
    return permissionModeSupported(name,mode);
  }
  function detail(mode:PermissionModeName) {
    if (supported(mode)) return t[`${mode}Detail`];
    if (mode==="auto" || mode==="plan") return t[`${mode}Unsupported`].replace("{{vendor}}",()=>providerLabel(vendor()) || vendor() || "");
    return "This provider's approval controls are unavailable.";
  }
  function select(mode:PermissionModeName) {
    if (blocked() || !supported(mode) || current()===mode) return;
    if (props.draft) store.draftPermissionMode.set(mode);
    else store.setSessionPermissionMode(mode);
  }
  return <Menu placement="top" align="start" offset={4} popupClass={MENU_POPUP_CLASS}
    trigger={<Button testID={id+"-btn"} disabled={blocked()} class={COMPOSER_PILL+" min-w-0 shrink"}
      accessibilityLabel={t.aria+": "+label()}
      tooltip={tip()?<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{tip()}</Text></Tooltip>:undefined}>
      {current()==="bypass"?<Icon name="shieldAlert" size={13} tone="destructive"/>:
        current()==="auto"?<Icon name="shieldHalf" size={13} />:
        known()?<Icon name="shieldCheck" size={13}/>:<Icon name="shieldQuestion" size={13} tone="warn"/>}
      <Text class={"text-xs truncate shrink "+(current()==="bypass"?"text-destructive":known()?"text-foreground":"text-warn")}>{label()}</Text>
      {props.draft?null:<Icon name="chevronUp" size={12}/>}
    </Button>}>
    <View style={{width:Math.max(0,Math.min(320,windowSize().width-40))}}>
      {PERMISSION_MODES.map(mode=><MenuItem testID={id+"-"+mode} class={MENU_ITEM_CLASS}
        disabled={!supported(mode)} onSelect={()=>select(mode)}>
        <MenuCheck selected={mode===current()}/>
        <View class="flex-1">
          <Text class="text-popover-foreground text-xs">{t[mode]}</Text>
          <Text class="text-muted-foreground text-xs">{detail(mode)}</Text>
        </View>
      </MenuItem>)}
      {known()?null:<MenuItem class={MENU_ITEM_CLASS} disabled>
        <MenuCheck selected/>
        <View class="flex-1">
          <Text class="text-warn text-xs">{label()}</Text>
          <Text class="text-muted-foreground text-xs">{t.unknownDetail}</Text>
        </View>
      </MenuItem>}
    </View>
  </Menu>;
}
