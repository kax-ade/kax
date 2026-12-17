import { cleanup, signal, Text, View } from "nsh";
import { Input } from "../ui/Input";
import { parseRegistryUrl, type RegistryUrlRefusal } from "../../../packages/client/src/plugins/registryUrl";
import { settingsLabels } from "../locale";
import type { KaxStore } from "../store";

export function RegistryUrl(props:{store:KaxStore}) {
  const t=()=>settingsLabels(props.store.settings().locale).connection;
  const problems=()=>({empty:t().registryUrlEmpty,unparsable:t().registryUrlUnparsable,scheme:t().registryUrlScheme,tooLong:t().registryUrlTooLong});
  const draft=signal<string|null>(null);
  const issue=signal<RegistryUrlRefusal|null>(null);
  let pending:string|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  function commit() {
    clearTimeout(timer);
    const registryUrl=pending;
    pending=undefined;
    if (registryUrl && registryUrl!==props.store.catalog.url()) props.store.updateSettings({registryUrl});
  }
  function edit(value:string) {
    draft.set(value);
    clearTimeout(timer);
    const result=parseRegistryUrl(value);
    issue.set(result.ok?null:result.reason);
    pending=result.ok?result.url:undefined;
    if (pending) timer=setTimeout(commit,500);
  }
  cleanup(commit);
  return <View class="gap-1">
    <Text class="text-xs text-muted-foreground">{t().registryUrl}</Text>
    <Input testID="registry-url" accessibilityLabel={t().registryUrlAria}
      class="h-8 border border-input rounded-md px-2 text-sm text-foreground font-mono"
      value={draft()??props.store.catalog.url()} onChange={e=>edit(e.value)}
      onBlur={()=>{commit();draft.set(null);issue.set(null);}}/>
    {issue()?<Text role="alert" class="text-xs text-destructive">{problems()[issue()!]}</Text>:
      <Text class="text-xs text-muted-foreground">{t().registryUrlHint}</Text>}
  </View>;
}
