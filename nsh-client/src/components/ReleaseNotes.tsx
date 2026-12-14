import { cleanup, effect, List, openUrl, signal, Storage, Text, View } from "nsh";
import { Button, Dialog, TextView } from "nsh/base";
import { shellInfo } from "nsh/updater";
import { parseChangelog, type ChangelogEntry } from "../../../packages/client/scripts/changelog.mjs";
import { decideWhatsNew } from "../../../packages/client/src/changelog/whatsNew";
import { settings } from "../../../packages/client/src/i18n/catalogs/en/settings";
import type { KaxStore } from "../store";

const t=settings.whatsNew;
const button="h-8 px-3 justify-center rounded-md bg-accent hover:bg-row-selected";
const key="kax.lastSeenVersion";
const read=async(store:KaxStore)=>parseChangelog(await store.changelog());

export function ReleaseNotes(props:{
  store:KaxStore; close:()=>void; delta?:{version:string;entries:ChangelogEntry[]};
}) {
  const full=signal(!props.delta);
  const entries=signal<ChangelogEntry[]|null>(props.delta?.entries??null);
  const failed=signal(false);
  let closed=false;
  cleanup(()=>{closed=true;});
  async function load() {
    full.set(true);
    failed.set(false);
    entries.set(null);
    try {
      const data=await read(props.store);
      if (!data.length) throw Error();
      if (!closed) entries.set(data);
    } catch {
      if (closed) return;
      failed.set(true);
      full.set(!props.delta);
      entries.set(props.delta?.entries??[]);
    }
  }
  if (!props.delta) void load();
  const title=()=>full()?t.titleFull:t.titleSince.replace("{{version}}",props.delta!.version);
  return <Dialog open accessibilityLabel={title()} backdropClass="bg-black/50"
    class="m-auto w-[660px] max-w-[95%] h-[560px] max-h-[90%] bg-background shadow-lg rounded-xl p-4 gap-3"
    onOpenChange={e=>{if (!e.open) props.close();}}>
    <Text class="text-base font-semibold text-foreground">{title()}</Text>
    {failed()?<Text class="text-sm text-destructive">{t.failed}</Text>:null}
    {!entries()?.length?<Text class="flex-1 text-sm text-muted-foreground">{failed()?"":t.loading}</Text>:
    <List class="flex-1" each={entries()??[]} keyExtractor={entry=>entry.version}>
      {entry=><View class="gap-2 pb-6 pr-2">
        <Text class="text-sm text-muted-foreground">{entry().version+" · "+entry().date}</Text>
        <TextView selectable markdown={entry().markdown}
          onLinkPress={e=>{if (/^https?:\/\//i.test(e.url)) void openUrl(e.url).catch(()=>{});}}/>
      </View>}
    </List>}
    <View class="flex-row justify-end gap-2">
      {!full()||failed()?<Button testID="history-full" class={button} onPress={()=>void load()}>
        <Text class="text-xs text-foreground">{failed()?"Retry":t.viewFull}</Text>
      </Button>:null}
      <Button testID="history-close" class={button} onPress={props.close}>
        <Text class="text-xs text-foreground">{t.close}</Text>
      </Button>
    </View>
  </Dialog>;
}

export function LaunchNotes(props:{
  store:KaxStore; version?:string; storage?:Pick<typeof Storage,"getItem"|"setItem">;
}) {
  const store=props.store;
  const storage=props.storage??Storage;
  const delta=signal<{version:string;entries:ChangelogEntry[]}|null>(null);
  let done=false;
  function record(version:string) {
    done=true;
    delta.set(null);
    void storage.setItem(key,version).catch(()=>{});
  }
  effect(()=>{
    if (done || !store.settingsLoaded() || store.setupOpen() || store.settingsOpen() || store.pluginsOpen() ||
        store.commandPaletteOpen() || store.machineSettingsTarget() || store.projectDialog() || store.workspaceDialog()) return;
    let cancelled=false;
    cleanup(()=>{cancelled=true;});
    async function check() {
      const version=props.version??shellInfo().version;
      if (!version) {done=true;return;}
      const [seen,entries]=await Promise.all([storage.getItem(key),read(store)]);
      if (cancelled || done) return;
      const decision=decideWhatsNew(seen??undefined,version,entries);
      done=true;
      if (decision.kind==="record") record(version);
      if (decision.kind==="show") {
        delta.set({version,entries:decision.entries});
      }
    }
    void check().catch(()=>{if (!cancelled) done=true;});
  });
  function close() {
    const shown=delta();
    if (shown) record(shown.version);
  }
  return <>{delta()?<ReleaseNotes store={store} delta={delta()!} close={close}/>:null}</>;
}
