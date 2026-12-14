import { cleanup, Scroll, Text, View, signal } from "nsh";
import { Button, Dialog, Input } from "nsh/base";
import type { KaxStore } from "../../store";
import type { RemoteMachineInfo } from "../../types";
import { Icon } from "../../ui/icons";

export type RemoteTarget = {store:KaxStore; machine:RemoteMachineInfo;origin?:"local"|"relay"};

export function RemoteFolderPicker(props: {target: RemoteTarget; initial:string; select:(path:string)=>void; cancel:()=>void; file?:boolean}) {
  const {store,machine,origin="relay"} = props.target;
  type Listing = Awaited<ReturnType<KaxStore["browseRemote"]>>;
  const roots = signal<Listing["roots"]>(undefined);
  const listing = signal<Listing | null>(null);
  const path = signal(props.initial);
  const loading = signal(false);
  const failure = signal("");
  const active = () => (props.target.origin ?? "relay") === origin && props.target.machine.machineId === machine.machineId &&
    (origin==="local" ? store.connectionState()==="connected" :
      store.relayState()==="connected" && store.remoteMachines().some(m => m.machineId === machine.machineId && m.online));
  const button = "px-3 h-8 rounded-md hover:bg-accent justify-center disabled:opacity-40";
  let version = 0;
  cleanup(()=>{version++;});
  function cancel() {
    version++;
    props.cancel();
  }
  async function load(value?:string) {
    const ticket = ++version;
    loading.set(true);
    failure.set("");
    listing.set(null);
    try {
      if (!roots()?.length) {
        const answer = await store.browseRemote(machine.machineId,undefined,origin);
        if (ticket !== version || !active()) return;
        roots.set(answer.roots ?? []);
        value ||= answer.home || answer.roots?.[0]?.path;
      }
      if (!value) throw new Error("No folders available.");
      path.set(value);
      const result = await store.browseRemote(machine.machineId,value,origin);
      if (ticket !== version || !active()) return;
      path.set(result.path ?? value);
      listing.set(result);
    } catch (err) {
      if (ticket === version) failure.set(String(err));
    } finally { if (ticket === version) loading.set(false); }
  }
  void load(props.initial);
  const select = () => {
    const current = listing()?.path;
    if (!active() || !current || current !== path()) return;
    props.select(current);
  };
  const parent = () => roots()?.some(r => r.path === listing()?.path) ? undefined : listing()?.parent;
  return <Dialog open accessibilityLabel={"Browse " + machine.name} backdropClass="bg-black/50" onOpenChange={e => { if (!e.open) cancel(); }}
    class="m-auto w-[896px] max-w-[90%] h-[680px] max-h-[85%] rounded-xl bg-background shadow-lg overflow-hidden">
    <Text class="text-sm font-semibold text-foreground px-4 py-3 border-b border-divider">{"Browse " + machine.name}</Text>
    <View class="flex-row items-center gap-2 p-3">
      <Button class={button} disabled={!parent()} onPress={() => void load(parent()!)} accessibilityLabel="Parent folder">
        <Text class="text-foreground text-sm">↑</Text>
      </Button>
      <Input accessibilityLabel="Path" class="flex-1 h-8 border border-input rounded-sm px-2 text-xs font-mono text-foreground"
        placeholder="Type or paste a path" value={path()} onChange={e => path.set(e.value)} onSubmit={() => { if (path().trim()) void load(path().trim()); }}/>
      <Button class={button} disabled={!path().trim()} onPress={() => void load(path().trim())}><Text class="text-sm text-foreground">Go</Text></Button>
    </View>
    <View class="flex-row flex-1 border-t border-divider">
      <Scroll class="w-44 bg-accent" contentClass="p-2 gap-1">
        {(roots() ?? []).map(r => <Button class="h-8 px-2 justify-center hover:bg-row-selected rounded-md" onPress={() => void load(r.path)}>
          <Text class="text-sm text-foreground truncate">{r.name}</Text>
        </Button>)}
      </Scroll>
      <Scroll class="flex-1" contentClass="p-2 gap-1">
        {loading() ? <Text class="text-xs text-muted-foreground">Listing this folder...</Text> : null}
        {failure() ? <View class="gap-2">
          <Text class="text-xs text-destructive">{failure()}</Text>
          <Button class={button + " self-start"} onPress={() => void load(path())}><Text class="text-sm text-foreground">Retry</Text></Button>
        </View> : null}
        {(listing()?.entries ?? []).filter(e => e.isDir).sort((a,b) => a.name.localeCompare(b.name)).map(e =>
          <Button testID={"open-dir-" + e.name} class="flex-row h-8 rounded-md items-center gap-2 px-2 hover:bg-accent" onPress={() => void load(e.path)}>
            <Icon name="folder" size={14}/><Text class="text-sm text-foreground truncate">{e.name}</Text>
          </Button>
        )}
        {props.file ? (listing()?.entries ?? []).filter(e => !e.isDir).sort((a,b) => a.name.localeCompare(b.name)).map(e =>
          <Button testID={"select-file-" + e.name} class={button} disabled={!active() || path() !== listing()?.path}
            onPress={() => { if (active() && path() === listing()?.path) props.select(e.path); }}>
            <Text class="text-xs font-mono text-foreground truncate">{e.name}</Text>
          </Button>
        ) : null}
        {listing()?.truncated ? <Text class="text-xs text-muted-foreground">Some entries in this folder were not listed.</Text> : null}
      </Scroll>
    </View>
    <View class="p-3 border-t border-divider flex-row gap-2 justify-end">
      <Button class={button} onPress={cancel}><Text class="text-sm text-foreground">Cancel</Text></Button>
      {!props.file ? <Button testID="select-folder" class={button + " bg-primary"} disabled={!active() || !listing()?.path || path() !== listing()?.path} onPress={select}>
        <Text class="text-sm text-primary-foreground">Select folder</Text>
      </Button> : null}
    </View>
  </Dialog>;
}
