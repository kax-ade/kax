import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Input } from "../ui/Input";
import { settingsLabels } from "../locale";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { RegistryUrl } from "./RegistryUrl";
import { RelayOnlySwitch } from "./RelayOnlySwitch";
import { DaemonControls } from "./DaemonControls";



export function DaemonAddress(props:{store:KaxStore;setup?:boolean}) {
  const store=props.store;
  const t=()=>settingsLabels(store.settings().locale).connection;
  const expanded=signal(!props.setup);
  const discovered=()=>store.lockSummary()?.found?"ws://127.0.0.1:"+store.lockSummary()!.port:
    store.daemonUrl() || "ws://127.0.0.1:7878";
  return <View class="gap-2">
    <DaemonControls store={store}/>
    {props.setup?<Button testID="setup-address" class="flex-row gap-2 items-center self-start h-8 rounded-md hover:bg-accent"
      accessibilityState={{expanded:expanded()}} onPress={()=>expanded.set(!expanded())}>
      <Icon name="sliders" size={14} tone="muted"/>
      <Text class="text-xs text-foreground">{settingsLabels(store.settings().locale).quickSetup.engineAddress}</Text>
    </Button>:null}
    {expanded()?<>
      <Text class="text-xs text-muted-foreground">{t().daemonUrl}</Text>
      <Input testID="daemon-address" accessibilityLabel={t().daemonUrlAria}
        class="h-8 border border-input rounded-md px-2 text-sm text-foreground font-mono"
        placeholder={discovered()} value={store.settings().daemonAddress??""}
        onChange={e=>store.updateSettings({daemonAddress:e.value})}/>
      {store.connectionState()==="connected"?<Text class="text-xs text-muted-foreground">{t().applyOnNextConnect}</Text>:null}
    </>:null}
    {store.connectionError() && (!props.setup || store.connectionState()==="connected")?
      <Text role="alert" class="text-xs text-destructive">{store.connectionError()}</Text>:null}
    {!props.setup?<RegistryUrl store={store}/>:null}
    <RelayOnlySwitch store={store}/>
    {!props.setup?<View class="gap-1">
      <Text class="text-xs font-medium text-muted-foreground">{t().storageHeading}</Text>
      <Text class="text-xs text-muted-foreground">{t().storageLocal}</Text>
      <Text class="text-xs text-muted-foreground">{t().storageRelay}</Text>
    </View>:null}
  </View>;
}
