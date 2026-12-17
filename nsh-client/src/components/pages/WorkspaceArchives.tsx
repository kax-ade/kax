import { cleanup, effect, Text, untracked, View } from "nsh";
import { Button, Dialog, Menu, MenuItem, Tooltip } from "nsh/base";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS, TOOLTIP_CLASS } from "../../ui/tokens";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { Input } from "../../ui/Input";
import type { KaxStore } from "../../store";
import { storageBytes, type StorageChoice } from "../../workspaceArchives";
import { field, smallButton } from "./NewProjectPage";
import {ArchiveViewer} from "./ArchiveViewer";

function updatedAt(seconds:number) {
  const date=new Date(seconds*1000);
  return seconds>0 && Number.isFinite(date.getTime())?" · "+date.toISOString().slice(0,10):"";
}

export function WorkspaceArchives(props:{store:KaxStore}) {
  const policy = untracked(props.store.archiveManager);
  const t=session.forkSessionDialog;
  const name=(m:{name:string;online?:boolean})=>m.online===false?t.machineOffline.replace("{{name}}",()=>m.name):m.name;
  effect(()=>{
    if(!policy.live()) {policy.cancelFork();policy.viewing.set(null);}
    else if(policy.forking() && !policy.selected() && !policy.forkBusy()) policy.targetId.set(policy.forkTargets()[0]?.machineId??"");
  });
  cleanup(policy.close);
  effect(()=>{if (!policy.editable()) policy.confirmation.set(null);});
  effect(()=>{
    const row=policy.deleting();
    if(row && !policy.owns(row)) policy.cancelDelete();
  });
  untracked(()=>void policy.load());
  const disabled = () => !policy.editable() || !!policy.confirmation();
  const raw = () => policy.confirmation()==="raw";
  function option(mode:StorageChoice,label:string,body:string) {
    return <Button testID={"archive-mode-"+mode} class={"p-3 gap-1 rounded-md border "+
      (policy.mode()===mode?"bg-accent border-primary":"border-divider hover:bg-accent")}
      disabled={disabled() || (mode==="raw" && policy.rawBlocked())}
      onPress={()=>{policy.saved.set(false);policy.mode.set(mode);}}>
      <Text class="text-sm font-medium text-foreground">{label}</Text>
      <Text class="text-xs text-muted-foreground">{body}</Text>
      {mode==="raw" && policy.rawBlocked() && !policy.loading() ? <Text class="text-xs text-warn">{!policy.inventory() && policy.current()!=="encrypted"?
        "Cannot verify encrypted archive history. Refresh to try again.":
        "Switching from encrypted to raw mode is disabled once a workspace uses encrypted archives."}</Text> : null}
    </Button>;
  }
  return <View class="gap-4">
    {policy.loading() ? <Text class="text-sm text-muted-foreground">Loading archive settings…</Text> : null}
    {policy.settings()?.storageConfigured===false ? <Text class="text-xs text-warn">Object storage is not configured on this relay. Ask the server operator to configure S3 storage before relying on relay archives.</Text> : null}
    {policy.settings() ? <View class="gap-3">
      <Text class="text-xs font-medium text-foreground">Session storage mode</Text>
      <Text class="text-xs text-muted-foreground">Choose whether session transcripts stay only on each daemon’s disk or are archived to this relay. Even in distributed mode, live session metadata (titles, machine presence, workspace membership) reaches the relay.</Text>
      {option("distributed","Distributed (local only)","Session transcripts stay on each machine. No new transcripts are uploaded to the relay.")}
      {option("raw","Relay · Raw (plaintext)","Transcripts are uploaded unencrypted to relay object storage (TLS in transit, optional server-side encryption at rest). The server operator and workspace owner can read transcripts. No recovery keys required.")}
      {option("encrypted","Relay · Encrypted (end-to-end)","Transcripts are encrypted client-side on the daemon before upload. Without a relay grant key, the relay stores ciphertext only; in trusted workspaces where a relay grant key is configured, the relay holds a re-sealing wrap.")}
      {policy.current()!=="distributed" && policy.mode()==="distributed" ? <Text class="text-xs text-muted-foreground">Switching back to distributed stops new uploads. Existing relay archives remain readable (frozen) until deleted by their owner or expired by retention.</Text>:null}
      <View class="flex-row flex-wrap gap-3">
        <View class="gap-1 flex-1 min-w-40">
          <Text class="text-xs text-foreground">Retention (days, 0 = keep indefinitely)</Text>
          <Input testID="archive-retention" accessibilityLabel="Retention days" class={field} disabled={disabled()}
            value={policy.days()} onChange={e=>{policy.saved.set(false);policy.days.set(e.value);}}/>
        </View>
        <View class="gap-1 flex-1 min-w-40">
          <Text class="text-xs text-foreground">Workspace quota (MiB, 0 = unlimited)</Text>
          <Input testID="archive-quota" accessibilityLabel="Workspace quota" class={field} disabled={disabled()}
            value={policy.quota()} onChange={e=>{policy.saved.set(false);policy.changed.set(true);policy.quota.set(e.value);}}/>
        </View>
      </View>
      {!policy.valid()?<Text class="text-xs text-destructive">Enter whole days and a nonnegative quota.</Text>:null}
      {policy.inventory() ? <Text class="text-xs text-muted-foreground">{storageBytes(policy.total())+" used"+
        (policy.valid() && policy.bytes()>0?" / "+storageBytes(policy.bytes()):"")}</Text> : null}
      <Button testID="archive-save" disabled={disabled() || !policy.valid()} class={smallButton+" self-start"}
        onPress={()=>void policy.save()}><Text class="text-xs text-foreground">{policy.saving()?"Saving…":"Save archive settings"}</Text></Button>
      {!policy.editable() && !policy.occupied() ? <Text class="text-xs text-muted-foreground">Only workspace owners and admins can change archive settings.</Text>:null}
      {policy.saved()?<Text class="text-xs text-muted-foreground">Archive settings saved.</Text>:null}
      {policy.current()==="encrypted" ? <View class="gap-1 border-t border-divider pt-3">
        <Text class="text-xs font-medium text-foreground">Recovery posture</Text>
        <Text class="text-xs text-muted-foreground">{"Mode: "+policy.settings()?.recoveryMode+
          (policy.settings()?.orgRecoveryPublicKey?" · org recovery key configured":"")}</Text>
      </View>:null}
    </View>:null}
    {policy.failure()?<Text class="text-xs text-destructive">{policy.failure()}</Text>:null}
    <View class="flex-row items-center gap-2 border-t border-divider pt-3">
      <Text class="text-xs font-medium text-foreground flex-1">{"Archived sessions"+(policy.inventory()?" ("+policy.inventory()!.archives.length+")":"")}</Text>
      <Button testID="archive-refresh" class={smallButton} disabled={policy.occupied()}
        onPress={()=>void policy.load()}><Text class="text-xs text-foreground">Refresh</Text></Button>
    </View>
    {policy.inventoryError()?<Text class="text-xs text-destructive">{"Could not list archived sessions: "+policy.inventoryError()}</Text>:null}
    {policy.inventory()?.archives.length===0?<Text class="text-xs text-muted-foreground">No archived sessions in this workspace yet.</Text>:null}
    {policy.forked()?<Text class="text-xs text-foreground">{t.forkRequested.replace("{{sessionId}}",()=>policy.forked())}</Text>:null}
    {policy.inventory()?.archives.map(row=><View class="flex-row items-center gap-2 p-2 border border-divider rounded-md">
      <View class="flex-1 gap-1">
        <Text class="text-xs font-mono text-foreground truncate">{row.sessionId}</Text>
        <View class="flex-row gap-2 flex-wrap">
          <Text class="text-xs text-muted-foreground">{row.vendor}</Text>
          <Text class={row.hasRawChunks?"text-xs text-warn":"text-xs text-muted-foreground"}>
            {row.hasRawChunks?(row.hasSealedChunks?"Mixed (raw + encrypted)":"Plaintext"):row.hasSealedChunks?"Encrypted":"No chunks"}
          </Text>
          <Text class={row.status==="partial"?"text-xs text-warn":"text-xs text-muted-foreground"}>{row.status}</Text>
        </View>
        <Text class="text-xs text-muted-foreground">{storageBytes(row.totalBytes)+" · "+row.chunkCount+" chunks"+updatedAt(row.updatedAt)}</Text>
      </View>
      <Button testID={"view-archive-"+row.sessionId} accessibilityLabel={"View archive "+row.sessionId}
        class={smallButton} disabled={policy.occupied()} onPress={()=>policy.view(row)}>
        <Text class="text-xs text-foreground">View</Text>
      </Button>
      <View onMouseEnter={policy.refreshPins} onFocus={policy.refreshPins} tooltip={row.hasSealedChunks && !policy.eligible(row).length?<Tooltip class={TOOLTIP_CLASS}>
        <Text class="text-xs text-popover-foreground max-w-64">Connect to a target machine first so its signing key is pinned before forking an encrypted archive.</Text>
      </Tooltip>:undefined}>
        <Button testID={"fork-archive-"+row.sessionId} accessibilityLabel={"Fork archive "+row.sessionId}
          class={smallButton} disabled={policy.occupied() || !policy.eligible(row).length} onPress={()=>policy.requestFork(row)}>
          <Text class="text-xs text-foreground">{t.fork}</Text>
        </Button>
      </View>
      {policy.owns(row)?<Button testID={"delete-archive-"+row.sessionId} accessibilityLabel={"Delete archive "+row.sessionId}
        class={smallButton} disabled={policy.occupied()}
        onPress={()=>policy.requestDelete(row)}><Text class="text-xs text-destructive">Delete</Text></Button>:null}
    </View>)}
    {policy.viewing() && policy.live()?<ArchiveViewer policy={policy}/>:null}
    {policy.forking() && policy.live()?<Dialog open class="m-auto max-w-[90%] w-[448px] p-5 gap-3 bg-background rounded-xl"
      backdropClass="bg-black/50" accessibilityLabel={t.title} onOpenChange={e=>{if(!e.open) policy.cancelFork();}}>
      <Text class="text-base text-foreground font-semibold">{t.title}</Text>
      <Text class="text-xs text-foreground">{t.targetMachineLabel}</Text>
      <Menu placement="bottom" align="start" popupClass={MENU_POPUP_CLASS+" w-72"}
        trigger={<Button testID="fork-target" class={field} accessibilityLabel={t.targetMachineAria} disabled={policy.forkBusy() || !policy.forkTargets().length}>
          <Text class="text-xs text-foreground">{policy.selected()?name(policy.selected()!):t.noMachines}</Text>
        </Button>}>
        {policy.forkTargets().map(m=><MenuItem testID={"fork-target-"+m.machineId} class={MENU_ITEM_CLASS} onSelect={()=>policy.targetId.set(m.machineId)}>
          <Text class="text-xs text-popover-foreground">{name(m)}</Text>
        </MenuItem>)}
      </Menu>
      <Text class="text-xs text-foreground">{t.cwdLabel}</Text>
      <Input class={field} testID="fork-cwd" accessibilityLabel={t.cwdAria} disabled={policy.forkBusy()} value={policy.cwd()} onChange={e=>policy.cwd.set(e.value)}/>
      {policy.forkError()?<Text role="alert" class="text-xs text-destructive">{policy.forkError()}</Text>:null}
      <View class="flex-row justify-end gap-2">
        <Button class={smallButton} disabled={policy.forkBusy()} onPress={policy.cancelFork}><Text class="text-xs text-foreground">Cancel</Text></Button>
        <Button class={smallButton} testID="fork-confirm" disabled={policy.forkBusy() || !policy.selected()} onPress={()=>void policy.confirmFork()}>
          <Text class="text-xs text-foreground">{policy.forkBusy()?t.forking:t.fork}</Text>
        </Button>
      </View>
    </Dialog>:null}
    {policy.deleting() && policy.owns(policy.deleting()!)?<Dialog open class="m-auto max-w-[90%] w-[448px] p-5 gap-4 bg-background rounded-xl"
      backdropClass="bg-black/50" accessibilityLabel="Delete archived session?"
      onOpenChange={e=>{if(!e.open) policy.cancelDelete();}}>
      <Text class="text-base text-foreground font-semibold">Delete archived session?</Text>
      <Text class="text-sm text-muted-foreground">{"This permanently deletes "+policy.deleting()?.sessionId+" and all stored chunks from the relay. This cannot be undone."}</Text>
      {policy.deleteError()?<Text role="alert" class="text-xs text-destructive">{policy.deleteError()}</Text>:null}
      <View class="flex-row justify-end gap-2">
        <Button class={smallButton} testID="cancel-delete-archive" disabled={policy.deleteBusy()} onPress={policy.cancelDelete}>
          <Text class="text-xs text-foreground">Cancel</Text>
        </Button>
        <Button class={smallButton} testID="confirm-delete-archive" disabled={policy.deleteBusy()} onPress={()=>void policy.confirmDelete()}>
          <Text class="text-xs text-destructive">{policy.deleteBusy()?"Deleting…":"Delete permanently"}</Text>
        </Button>
      </View>
    </Dialog>:null}
    {policy.confirmation() && policy.editable() ? <Dialog open class="m-auto max-w-[90%] w-[448px] p-5 gap-4 bg-background rounded-xl"
      backdropClass="bg-black/50" accessibilityLabel="Archive storage confirmation"
      onOpenChange={e=>{if (!e.open) policy.confirmation.set(null);}}>
      <Text class="text-base text-foreground font-semibold">{raw()?"Enable plaintext relay archiving?":"Switch to end-to-end encrypted archiving?"}</Text>
      <Text class="text-sm text-muted-foreground">{raw()?
        "In raw relay mode, session transcripts are uploaded without end-to-end encryption. The server operator and workspace owner can read transcript contents. "+
        (Number(policy.days())>0?"Archives will be retained for "+policy.days()+" days unless deleted earlier by their owner.":"Retention is currently set to indefinite (archives remain until deleted by their owner)."):
        "This change is not retroactive. Existing plaintext chunks stay plaintext on the relay; only new turns and archives written after switching will be end-to-end encrypted. Once switched to encrypted mode, this workspace cannot return to raw mode."}</Text>
      <View class="flex-row flex-wrap justify-end gap-2">
        <Button class={smallButton} onPress={()=>policy.confirmation.set(null)}><Text class="text-xs text-foreground">Cancel</Text></Button>
        <Button testID="archive-confirm" class={smallButton} onPress={()=>void policy.save(true)}>
          <Text class={"text-xs "+(raw()?"text-destructive":"text-foreground")}>{raw()?"I understand, enable raw archiving":"Switch to encrypted"}</Text>
        </Button>
      </View>
    </Dialog>:null}
  </View>;
}
