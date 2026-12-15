import { computed, Scroll, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { Input } from "../../ui/Input";
import { workspace } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import { describeSource } from "../../../../packages/client/src/components/workspacePages/pluginInstallSources";
import type { packageActions } from "../../pluginInstall";
const t=workspace.pluginStore;
type Actions=ReturnType<typeof packageActions>;
const names={
  network:t.permissionNetwork,storage:t.permissionStorage,downloads:t.permissionDownloads,panel:t.permissionPanel,
  "data:sessions":t.permissionDataSessions,"data:git":t.permissionDataGit,"data:files":t.permissionDataFiles,
};
const button="border border-border px-3 py-1.5 rounded-full hover:bg-row-hover disabled:opacity-50";
export function PackageSources(props:{actions:Actions;local:boolean}) {
  const a=props.actions;
  const editing=computed(()=>a.draft()!==null);
  return <View class="gap-2">
    <View class="flex-row gap-2">
      {props.local?<Button testID="add-file" class={button} disabled={a.disabled()} onPress={()=>void a.prepare()}>
        <Text class="text-xs text-foreground">{t.packageAddFromFile}</Text>
      </Button>:null}
      <Button testID="add-url" class={button} disabled={a.disabled()} onPress={()=>{a.draft.set("");a.problem.set("");}}>
        <Text class="text-xs text-foreground">{t.packageAddFromUrl}</Text>
      </Button>
    </View>
    {editing()?<View class="gap-1">
      <Text class="text-xs text-muted-foreground">{t.packageUrlLabel}</Text>
      <View class="flex-row items-center gap-2">
        <Input testID="package-url" class="flex-1 px-2 h-8 border border-input rounded text-xs text-foreground"
          value={a.draft()??""} placeholder={t.packageUrlPlaceholder} onChange={e=>{a.draft.set(e.value);a.problem.set("");}}/>
        <Button testID="package-submit" disabled={a.disabled()} class={button} onPress={a.submit}><Text class="text-xs text-foreground">{t.packageUrlSubmit}</Text></Button>
        <Button testID="package-cancel" class={button} onPress={()=>a.draft.set(null)}><Text class="text-xs text-foreground">{t.packageUrlCancel}</Text></Button>
      </View>
      {a.problem()?<Text role="alert" class="text-xs text-destructive">{a.problem()}</Text>:null}
    </View>:null}
    {a.error() && !a.prompt()?<View class="flex-row items-center gap-2">
      <Text role="alert" class="flex-1 text-xs text-destructive">{a.error()}</Text>
      <Button class={button} onPress={()=>a.error.set("")}><Text class="text-xs text-foreground">{t.dismissError}</Text></Button>
    </View>:null}
  </View>;
}

export function PluginInstallDialog(props:{actions:Actions;name:string}) {
  const a=props.actions;
  const dialog=a.prompt()!;
  const {change,details}=dialog;
  const source=describeSource(dialog.source);
  const title=change?t.packageConfirmChangedTitle:t.packageConfirmTitle;
  const lead=change?(change.addedPermissions===undefined?t.packageConfirmChanged:
    change.addedPermissions.length?t.packageConfirmChangedAdded:t.packageConfirmChangedRemoved)
    .replace("{{version}}",()=>change.version):dialog.source.kind==="path"?t.packageConfirmLeadFile:t.packageConfirmLead;
  const detail=(label:string,value:string)=><View class="gap-1">
    <Text class="text-xs text-muted-foreground">{label}</Text>
    <Text class="text-xs text-foreground">{value}</Text>
  </View>;
  return <Dialog open accessibilityLabel={title} backdropClass="bg-black/50"
    class="m-auto w-[480px] max-w-[92%] h-[640px] max-h-[90%] p-5 gap-3 rounded-xl shadow-lg bg-background"
    onOpenChange={e=>{if (!e.open) a.dismiss();}}>
    <Text class="text-base font-semibold text-foreground">{title}</Text>
    <Scroll class="flex-1" contentClass="gap-3">
      <Text class="text-sm text-foreground">{lead.replace("{{machine}}",()=>props.name)}</Text>
      {change?detail(t.catalogConfirmPlugin,change.pluginId):null}
      {change?.addedPermissions?.map(p=><Text class="text-xs text-foreground">{names[p]}</Text>)}
      {details?<View class="gap-2">
        {detail(t.catalogConfirmPlugin,details.name)}
        {detail(t.catalogConfirmPublisher,details.publisher)}
        {detail(t.catalogConfirmVersion,details.version)}
        {detail(t.catalogConfirmPermissions,details.permissions.map(p=>names[p]).join(", ")||t.permissionsNone)}
        <Text class="text-xs text-muted-foreground">{t.catalogConfirmPermissionsNote}</Text>
        {details.sha256?detail(t.catalogConfirmDigest,details.sha256):null}
      </View>:null}
      {detail(t.packageConfirmSource,source.label)}
      <Text class="text-xs text-muted-foreground">{source.detail}</Text>
      <Text class="text-xs text-foreground">{t.packageConfirmPermissions}</Text>
    </Scroll>
    {a.error()?<Text role="alert" class="text-xs text-destructive">{a.error()}</Text>:null}
    <View class="flex-row gap-2 justify-end">
      {change && a.error()?<Button testID="package-close" class={button} onPress={a.dismiss}>
        <Text class="text-sm text-foreground">Close</Text>
      </Button>:null}
      <Button testID="package-decline" class={button} disabled={a.busy()} onPress={()=>a.answer(false)}>
        <Text class="text-sm text-foreground">{change?t.packageConfirmChangedDecline:t.packageConfirmCancel}</Text>
      </Button>
      <Button testID="package-accept" class="px-3 py-1.5 rounded-full bg-primary" disabled={a.disabled()} onPress={()=>a.answer(true)}>
        <Text class="text-sm text-primary-foreground">{change?t.packageConfirmChangedAccept:t.packageConfirmAdd}</Text>
      </Button>
    </View>
  </Dialog>;
}
