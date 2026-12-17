import { cleanup, computed, effect, keymap, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Dialog, Menu, MenuItem, Tooltip } from "nsh/base";
import { Input } from "../../ui/Input";
import { draftField, type KaxStore } from "../../store";
import type { ProjectInfo } from "../../types";
import { pathKey, projectEntries, projectKey, projectMachines, registeredProject } from "../../projects";
import { localFiling } from "../../localFiling";
import { Icon } from "../../ui/icons";
import { formatRelativeTime, ICON_BTN_24, MENU_ITEM_CLASS, MENU_POPUP_CLASS, SECTION_LABEL, SETTINGS_DIALOG_SIZE, TOOLTIP_CLASS } from "../../ui/tokens";
import { moveConfirmation, MoveFolderConfirm } from "./MoveFolderConfirm";
import { OwnerSection, ProjectAccessStatus, ProjectPermissions } from "./ProjectPermissions";
import { creationLabels, field, FolderAdder, FolderBrowse, ProjectMachine, smallButton } from "./NewProjectPage";
import { settingsFrame, SettingsSectionPicker } from "../SettingsSectionPicker";
import { localBinding } from "../../sessionView";
import { machineCatalog } from "../../locale";
import { arrangeDetected, type DetectedSort, type DetectedGroup } from "../../../../packages/client/src/components/machine/detectedFolders";

const sections = ["General", "Folders", "Permissions"] as const;

export function ProjectSettings(props: {store: KaxStore}) {
  const {store} = props;
  const route = store.projectDialog()!;
  let mounted = true;
  cleanup(()=>{mounted=false;});
  const section = signal(route.section);
  const frame = settingsFrame();
  const held = signal(route.entry);
  // A daemon can promote a former child when the root is removed. An
  // unrelated project that merely received one of our folders is never it.
  const entries=computed(()=>projectEntries(store.projects()));
  const current = computed(() => {
    const old=held();
    const exact=entries().find(p=>p.key===old.key && p.root.origin===old.root.origin);
    if (exact || old.root.sharedId || old.root.origin==="relay") return exact;
    return entries().find(p=>!p.root.sharedId && !p.root.parentProjectId && p.root.origin!=="relay" &&
      !!p.root.machineId && !!p.root.projectId && old.folders.some(f=>f.machineId===p.root.machineId && f.projectId===p.root.projectId));
  });
  effect(()=>{
    const next=current();
    const old=untracked(held);
    if (next && (next.key!==old.key || next.root.name!==old.root.name ||
        next.folders.length!==old.folders.length ||
        next.folders.some((f,i)=>f.projectId!==old.folders[i]?.projectId || f.machineId!==old.folders[i]?.machineId)))
      held.set(next);
  });
  const entry = () => current() ?? held();
  const root = () => entry().root;
  const projectPath=()=>root().path ?? entry().folders[0]?.path ?? (root().sharedId?"org:"+root().sharedId:entry().key);
  const localProject = () => !root().sharedId && root().origin !== "relay";
  const local = () => localProject() && !!root().projectId && root().machineId === store.daemonInfo()?.machineId;
  const workspace = () => store.shared.workspaces().find(w => w.workspaceId === root().workspaceId);
  const online = () => projectMachines(store.remoteMachines(),root().workspaceId);
  const chosen = signal("");
  const machine = () => online().find(m => m.machineId === chosen());
  const {workspaceId,sharedId}=root();
  const account=store.relayAccountId();
  const server=store.relayUrl();
  const editor=computed(()=>{
    if (!sharedId || !workspaceId) return undefined;
    store.shared.connection();
    return store.shared.edit(workspaceId,sharedId);
  });
  effect(()=>{
    const session=editor();
    if (!session) return;
    if (store.relayAccountId()!==account || store.relayUrl()!==server || store.shared.selected()!==workspaceId) {
      if (store.projectDialog()===route) store.projectDialog.set(null);
      return;
    }
    if (store.shared.offline() || store.relayState()!=="connected") return;
    untracked(()=>void session.load());
  });
  // A roster can arrive after the dialog opens. Once selected, never replace
  // that destination just because another machine comes online first.
  const preferred = () => {
    const bound=localBinding(store);
    if (bound) return bound;
    const filter=store.machineFilter();
    return filter!=="all" && filter!=="local" ? filter : undefined;
  };
  effect(()=>{
    if (!editor() || chosen()) return;
    const id=preferred() ?? (editor()!.access().canWrite ? online()[0]?.machineId : undefined);
    if (id) chosen.set(id);
  });
  const canManage = () => local() || editor()?.access().canManage;
  const move = moveConfirmation();
  const canEditMachine = () => !!machine() && editor()?.access().canWrite && store.shared.writableMachine(machine()!.machineId);
  function detach(folder:ProjectInfo, unregister:boolean) {
    if (!editor() || !canEditMachine() || folder.machineId !== machine()?.machineId || !folder.checkoutId) return;
    void run(async () => {
      await editor()!.detach(folder.checkoutId!,unregister,folder.projectId);
      notice.set((!unregister && folder.projectId ? labels().unfiledOrg : labels().unfiledOrgOnly)
        .replace(/{{(path|project)}}/g,(_,key)=>key==="path"?folder.path??"":root().name));
    });
  }
  const path = draftField(()=>JSON.stringify([entry().key,editor() ? chosen() : root().machineId]),"");
  const name = signal(root().name);
  const query = signal("");
  const sort = signal<DetectedSort>("sessions");
  const group = signal<DetectedGroup>("location");
  const busy = signal(false);
  const project=()=>creationLabels(store).project;
  const labels=()=>project().panel;
  const settings=()=>project().settings;
  const sectionTitle=(id:string)=>id==="General"?settings().general:id==="Folders"?settings().folders:settings().permissions;
  const deletion=()=>project().delete;
  const detected=()=>machineCatalog(store.settings().locale).folders;
  const sortOptions=()=>({sessions:detected().sortSessions,recent:detected().sortRecent,name:detected().sortName});
  const groupOptions=()=>({location:detected().groupLocation,parent:detected().groupParent,none:detected().groupNone});
  const countFolders=(n:number)=>(n===1?detected().folderCount_one:detected().folderCount_other).replace("{{count}}",String(n));
  // Keep the chosen machine's folders in place when it disconnects. Only
  // machine() (the live target) may authorize browsing and edits.
  const here=()=>localProject()?root().machineId:editor()?chosen() || undefined:undefined;
  const grouped = computed(() => {
    const {root, folders}=entry();
    const groups=new Map<string,ProjectInfo[]>();
    for (const f of folders) {
      const id=f.machineId??"";
      if (!groups.has(id)) groups.set(id,[]);
      groups.get(id)!.push(f);
    }
    for(const rows of groups.values()) rows.sort((a,b)=>Number(b===root)-Number(a===root) ||
      (a.path??"").localeCompare(b.path??""));
    return groups;
  });
  const hereFolders=()=>here() ? grouped().get(here()!)??[] : [];
  const elsewhere=computed(()=>[...grouped()].filter(([id])=>id!==here()));
  const hostName=(id:string)=>store.machineDisplayName(id,localProject()?"local":"relay");
  const folderLabel=(f:ProjectInfo)=><Text class="font-mono text-xs text-foreground flex-1" style={{numberOfLines:1,textOverflow:"ellipsis-start"}}
    tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs font-mono text-popover-foreground max-w-96">{f.path}</Text></Tooltip>}>{f.path}</Text>;
  function sharedRow(f:ProjectInfo,editable:boolean) {
    return <View class="flex-row items-center gap-2 h-7 bg-accent px-2 rounded-md">
      <Icon name="folder" size={14}/>
      {folderLabel(f)}
      {f.checkoutId && editable && canEditMachine() && f.machineId===machine()?.machineId ? <>
        <Button class={ICON_BTN_24} testID={"unfile-checkout-" + f.checkoutId} disabled={busy()}
          accessibilityLabel={labels().unfileAria.replace("{{path}}",()=>f.path??"")}
          tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{labels().unfile}</Text></Tooltip>}
          onPress={() => detach(f,false)}><Icon name="folderOpen" size={13}/></Button>
        {f.projectId ? <Button class={ICON_BTN_24} testID={"remove-checkout-" + f.checkoutId} disabled={busy()}
          accessibilityLabel={labels().removeAria.replace("{{path}}",()=>f.path??"")}
          tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{labels().remove}</Text></Tooltip>}
          onPress={() => detach(f,true)}><Icon name="x" size={13}/></Button> : null}
      </> : null}
    </View>;
  }
  const error = signal("");
  const notice = signal("");
  // Refresh untouched fields when a teammate renames the project. Compare
  // with the previous stored value so a refresh never replaces unsaved typing.
  let seed = {key:entry().key, name:root().name};
  effect(() => {
    const next = {key:entry().key, name:root().name};
    if (next.key === seed.key && next.name === seed.name) return;
    const switched = next.key !== seed.key;
    const reset = switched || untracked(name) === seed.name;
    seed = next;
    if (reset) {
      name.set(next.name);
      if (switched || untracked(section) === "General") {
        error.set("");
        notice.set("");
      }
    }
  });
  const confirm = signal<{text: () => string; label: () => string; run: () => Promise<void>} | null>(null);
  let confirmedKey=entry().key;
  effect(()=>{
    const next=current()?.key;
    if (next!==confirmedKey || (sharedId && store.shared.offline())) {
      confirm.set(null);
      untracked(()=>move.answer(false));
    }
    confirmedKey=next??"";
  });
  function close() {
    if (busy()) return;
    if (choosing() && route.section!=="add" && current()) switchTo("Folders");
    else store.projectDialog.set(null);
  }
  function switchTo(page: typeof route.section) {
    if (choosing()) move.answer(false);
    if (page==="add") {
      pickerGeneration++;
      query.set("");
      group.set("location");
      sort.set("sessions");
    }
    section.set(page);
    error.set("");
    notice.set("");
    confirm.set(null);
  }
  async function run(work: () => Promise<void>) {
    if (busy()) return;
    busy.set(true);
    confirm.set(null);
    error.set("");
    notice.set("");
    try { await work(); }
    catch (err) { error.set(err instanceof Error ? err.message : String(err)); }
    finally { busy.set(false); }
  }
  const changed = () => !!name().trim() && name().trim() !== root().name;
  function rename() {
    if (!canManage() || !changed()) return;
    void run(async () => {
      const value = name().trim();
      if (editor()) await editor()!.rename(value);
      else store.updateSettings({projectNames: {...store.settings().projectNames, [entry().key]: value}});
      name.set(value);
      notice.set(settings().renamed);
    });
  }
  // Previews can finish in either order. Queue only decisions which need
  // the one move prompt; the store already serializes registry writes.
  const adding = signal<string[]>([]);
  let decisions = Promise.resolve();
  let pickerGeneration = 0;
  async function addDetected(folder:string) {
    const {machineId,projectId,name}=root();
    const key=pathKey(folder);
    if (!current() || !local() || !machineId || !projectId || adding().includes(key)) return;
    const generation=pickerGeneration;
    const address=store.daemonUrl();
    const pid=store.daemonInfo()?.pid;
    const valid=()=>store.daemonUrl()===address && store.daemonInfo()?.pid===pid &&
      store.daemonInfo()?.machineId===machineId && store.localProjects().some(p=>
        p.machineId===machineId && p.projectId===projectId && !p.parentProjectId);
    // Done leaves submitted adds running, but must never open a late
    // question or replace the feedback in a different dialog.
    const visible=()=>mounted && store.projectDialog()===route && generation===pickerGeneration &&
      choosing() && current()?.root.projectId===projectId;
    adding.update(rows=>[...rows,key]);
    error.set("");
    notice.set("");
    try {
      const resolved=await store.previewFolder(folder);
      if (!valid()) return;
      const plan=()=>localFiling(store,machineId,resolved,projectId,valid);
      const apply=async (filing:ReturnType<typeof plan>)=>{
        if (filing.moveFrom!==undefined && (!visible() || !await move.ask(resolved,filing.moveFrom))) return;
        const path=filing.already ? folder : (await filing.submit(folder)).path ?? resolved;
        if (visible()) {
          const copy=project().addFolder;
          notice.set((filing.already?copy.already:copy.added).replace(/{{(path|project)}}/g,(_,part)=>part==="path"?path:name));
        }
      };
      const filing=plan();
      if (filing.moveFrom===undefined) await apply(filing);
      else {
        // A prior move can promote the next folder or change its owner.
        // Wait through that write and read the claim again before asking.
        const next=decisions.then(async()=>{if (visible() && valid()) await apply(plan());});
        decisions=next.catch(()=>{});
        await next;
      }
    } catch (err) {
      if (visible()) error.set(project().addFolder.failed.replace(/{{(path|message)}}/g,(_,part)=>
        part==="path"?folder:err instanceof Error?err.message:String(err)));
    } finally {
      adding.update(rows=>rows.filter(row=>row!==key));
    }
  }
  function add(folder: string) {
    if (!current() || !folder) return;
    const key = path.key();
    const original = path();
    const valid = () => mounted && store.projectDialog() === route && !!current() && path.key() === key;
    const clearSubmitted = () => path.update(value=>value === original ? "" : value,key);
    const {sharedId,workspaceId} = root();
    const target = machine();
    if (sharedId && workspaceId && target && editor()?.access().canWrite) {
      void run(async () => {
        const completed = await store.shared.add(workspaceId,sharedId,target.machineId,folder,holder => move.ask(folder,holder));
        if (completed === false || !valid()) return;
        clearSubmitted();
        const message=completed===true?labels().alreadyInProject:project().addFolder.added;
        notice.set(message.replace(/{{(path|project)}}/g,(_,key)=>
          key==="project"?root().name:completed===true?folder:completed));
      });
      return;
    }
    if (!local()) return;
    void run(async () => {
      const registeredPath = await store.previewFolder(folder);
      if (!valid() || !local()) return;
      await fileFolder(folder, registeredPath, ()=>valid() && local(), clearSubmitted);
    });
  }
  async function fileFolder(folder: string, registeredPath: string, valid:()=>boolean, clearSubmitted:()=>void) {
    const filing=localFiling(store,root().machineId!,registeredPath,root().projectId!,valid);
    if (filing.already) {
      clearSubmitted();
      notice.set(labels().alreadyInProject.replace(/{{(path|project)}}/g,(_,key)=>key==="path"?folder:root().name));
      return;
    }
    if (filing.moveFrom!==undefined && !await move.ask(registeredPath,filing.moveFrom)) return;
    if (!valid()) return;
    const result=await filing.submit(folder);
    if (!valid()) return;
    clearSubmitted();
    switchTo("Folders");
    notice.set(project().addFolder.added.replace(/{{(path|project)}}/g,(_,key)=>key==="path"?result.path??registeredPath:root().name));
  }
  function remove(folder: ProjectInfo, unfile: boolean) {
    const old = entry();
    const sameMachine = () => store.daemonInfo()?.machineId === old.root.machineId;
    const stillFiled = () => {
      const live=current();
      return mounted && store.projectDialog() === route && local() && sameMachine() &&
        live?.key===old.key && live.folders.length===old.folders.length && (!unfile || live.folders.length>1) &&
        live.folders.every(f=>f.origin!=="relay" && old.folders.some(p=>p.projectId===f.projectId && p.path===f.path));
    };
    confirm.set({
      text: () => (unfile ? creationLabels(store).separate : creationLabels(store).remove).replace("{{path}}",()=>folder.path??""),
      label: () => unfile ? labels().unfile : labels().remove,
      run: async () => {
        await store.changeProject({remove: folder.projectId!},stillFiled);
        if (folder.projectId === old.root.projectId) {
          const heir = projectEntries(store.localProjects()).find(p => old.folders.some(f => projectKey(f) === p.key));
          const names = {...store.settings().projectNames};
          const oldName = names[old.key];
          delete names[old.key];
          if (heir) {
            held.set(heir);
            if (oldName && !names[heir.key]) names[heir.key] = oldName;
            name.set(names[heir.key] || heir.root.name);
          }
          store.updateSettings({projectNames:names});
        }
        if (unfile) {
          try {
            await store.changeProject({path: folder.path!},sameMachine);
            notice.set(labels().unfiledLocal.replace("{{path}}",()=>folder.path!));
          } catch (err) {
            const message=err instanceof Error ? err.message : String(err);
            throw new Error(labels().unfileReAddFailed.replace(/{{(path|message)}}/g,
              (_,key)=>key==="path"?folder.path!:message),{cause:err});
          }
        }
        if (old.folders.length === 1 && store.projectDialog()===route) store.projectDialog.set(null);
      }
    });
  }
  function removeAll() {
    const old = entry();
    if (!canManage()) return;
    const session=editor();
    if (session) {
      confirm.set({text:()=>deletion().confirmTitle.replace("{{name}}",()=>old.root.name)+" "+
        deletion().confirmOrg.replace("{{workspace}}",()=>workspace()?.name??""), label:()=>deletion().confirm,
        run: async () => {
          await session.remove();
          if (store.projectDialog() === route) store.projectDialog.set(null);
        }});
      return;
    }
    const detail=()=>old.folders.length===1?deletion().confirmLocal_one:deletion().confirmLocal_other;
    confirm.set({text:()=>deletion().confirmTitle.replace("{{name}}",()=>old.root.name)+" "+
      detail().replace("{{count}}",String(old.folders.length)),label:()=>deletion().confirm,
      run: async () => {
        // The confirmation covers these registrations only. Recheck inside
        // the daemon queue, after any earlier mutation has settled.
        const pending=[...old.folders];
        const valid=()=>{
          const live=current();
          return mounted && store.projectDialog()===route && local() && live?.key===old.key &&
            live.folders.length===pending.length && pending.every(p=>p.projectId &&
              live.folders.some(f=>f.projectId===p.projectId && f.path===p.path && f.machineId===p.machineId));
        };
        while (pending.length) {
          await store.changeProject({remove:pending[pending.length-1].projectId!},valid);
          pending.pop();
        }
        const names={...store.settings().projectNames};
        if (Object.hasOwn(names,old.key)) {
          delete names[old.key];
          store.updateSettings({projectNames:names});
        }
      }});
  }
  const candidates = computed(() => {
    if (section()!=="add" || !current() || !local()) return [];
    const machineId=root().machineId!;
    const owned=new Set(entry().folders.filter(p=>p.machineId===machineId).map(p=>pathKey(p.path??"")));
    const rows = store.importableFolders().filter(f=>!owned.has(pathKey(f.path))).map(f=>({...f,machineId}));
    for (const p of store.projects()) {
      if (!p.path || p.machineId !== machineId || owned.has(pathKey(p.path))) continue;
      const chats = store.listed().filter(s => registeredProject(s,[p]) === p);
      rows.push({machineId,path:p.path, name:p.name, sessionCount:chats.length, lastActiveAt:chats.map(s => s.modifiedAt || s.startedAt || "").sort().pop() || ""});
    }
    return rows;
  });
  const choices=computed(()=>arrangeDetected(candidates(),{query:query(),sort:sort(),group:group()}));
  const picker = <K extends string,>(id:string,label:string,options:Record<K,string>,value:{():K;set:(next:K)=>void}) =>
    <Menu placement="bottom" align="end" popupClass={MENU_POPUP_CLASS + " w-40"}
      trigger={<Button testID={id} accessibilityLabel={label} class={field + " flex-row items-center gap-2"}><Text class="text-xs text-foreground">{options[value()]}</Text><Icon name="chevronDown" size={12}/></Button>}>
      {(Object.keys(options) as K[]).map(option => <MenuItem testID={id+"-"+option} class={MENU_ITEM_CLASS} onSelect={() => value.set(option)}><Text class="text-xs text-popover-foreground">{options[option]}</Text></MenuItem>)}
    </Menu>;
  const choosing = () => section() === "add";
  const filterFocused=signal(false);
  effect(()=>{
    if(!choosing() || !current()) { filterFocused.set(false); return; }
    if(filterFocused() && !move.pending() && !confirm())
      return keymap.bind("escape",close,{when:"always",overFocused:true});
  });
  const title = () => choosing() ? project().addFolder.title.replace("{{project}}",()=>root().name) : labels().editTitle.replace("{{name}}",()=>root().name);
  // Native Escape dismisses the dialog instance. Give the picker its own
  // instance so Settings is shown again even on native dismissal.
  const dialog = (detecting:boolean) => <Dialog testID="project-settings" open={true} animation="fade" accessibilityLabel={title()} backdropClass="bg-black/50"
    class={(detecting ? "m-auto w-[672px] max-w-[90%] h-[640px] max-h-[85%]" : SETTINGS_DIALOG_SIZE) + " rounded-xl bg-background shadow-lg overflow-hidden"}
    onOpenChange={e => { if (!e.open && detecting===choosing()) close(); }}>
    {detecting && current() ? <Text class="text-lg font-semibold text-foreground px-4 pt-4">{title()}</Text> :
    <View class="flex-row items-center gap-2 border-b border-divider px-4 py-2">
      <Text class="text-sm text-foreground font-semibold truncate flex-1">{title()}</Text>
      <Button testID="project-close" class="h-9 w-9 justify-center items-center rounded-md hover:bg-accent" onPress={close} accessibilityLabel={creationLabels(store).close}>
        <Icon name="x" size={16}/>
      </Button>
    </View>}
    {!current() ? <Text accessibilityLiveRegion="polite" class="text-muted-foreground p-6 text-sm">
      {labels().gone.replace("{{name}}",()=>held().root.name)}
    </Text> :
    detecting ? <View class="flex-1 px-4 py-2 gap-3">
      <Text class="text-xs text-muted-foreground">{project().addFolder.lead.replace("{{machine}}",()=>hostName(root().machineId || "local"))}</Text>
      <View class="flex-row flex-wrap gap-2">
        <Input testID="detected-filter" onFocus={()=>filterFocused.set(true)} onBlur={()=>filterFocused.set(false)} accessibilityLabel={detected().filterAria} autoFocus class={field + " flex-1 min-w-44"} placeholder={detected().filterPlaceholder} value={query()} onChange={e => query.set(e.value)} />
        {picker("detected-sort",detected().sortAria,sortOptions(),sort)}
        {picker("detected-group",detected().groupAria,groupOptions(),group)}
      </View>
      <Scroll class="flex-1" contentClass="gap-3">
        {choices().map(({key:label,folders:rows}) => <View class="gap-1">
          {label ? <View class="flex-row gap-2 items-center"><Text class="text-muted-foreground font-mono text-xs shrink">{label}</Text>
            <Text class="text-muted-foreground text-xs">{countFolders(rows.length)}</Text></View> : null}
          {rows.map(row => <View class="rounded-md bg-accent flex-row items-center gap-2 px-2 py-1">
            <View class="flex-1 min-w-0" tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{row.path}</Text></Tooltip>}>
              <Text class="text-sm font-medium text-foreground truncate">{row.name}</Text>
              <Text class="text-xs text-muted-foreground font-mono">{row.path}</Text>
            </View>
            <View class="items-end">
              <Text class="text-xs text-muted-foreground">{(row.sessionCount===1?detected().sessionCount_one:detected().sessionCount_other).replace("{{count}}",String(row.sessionCount))}</Text>
              {Number.isFinite(Date.parse(row.lastActiveAt)) ? <Text class="text-xs text-muted-foreground">{detected().lastUsed.replace("{{when}}",formatRelativeTime(row.lastActiveAt))}</Text> : null}
            </View>
            <Button testID={"add-to-project-" + row.path} accessibilityLabel={detected().addAria.replace("{{path}}",()=>row.path)} class={smallButton + " bg-card"} disabled={!local() || adding().includes(pathKey(row.path))} onPress={() => void addDetected(row.path)}><Text class="text-xs text-foreground">{detected().add}</Text></Button>
          </View>)}
        </View>)}
        {!choices().length ? <Text class="text-muted-foreground text-xs">{candidates().length?
          detected().detectedNoMatch.replace("{{query}}",()=>query().trim()):detected().detectedNone}</Text> : null}
      </Scroll>
      {error()?<Text accessibilityLiveRegion="assertive" class="text-xs text-destructive">{error()}</Text>:null}
      {notice()?<Text accessibilityLiveRegion="polite" class="text-xs text-muted-foreground">{notice()}</Text>:null}
      <View class="flex-row items-center gap-2">
        <Text class="text-xs text-muted-foreground flex-1">{countFolders(candidates().length)}</Text>
        <FolderBrowse store={store} destination={path.key()} value="" add={addDetected} label={project().addFolder.browse}
          busy={!local() || busy() || !!confirm() || !!move.pending()} />
        <Button testID="detected-done" class="h-8 justify-center rounded-md px-3 hover:bg-accent" onPress={close}>
          <Text class="text-sm text-foreground">{detected().done}</Text>
        </Button>
      </View>
    </View> : <View class="flex-1 flex-row" onLayout={e=>frame.measure(e.bounds.size.width)}>
      {!frame.compact() ? <View accessibilityLabel={settings().navAria} class="w-44 h-full p-2 bg-accent">
        <View testID="project-rail-title" tooltip={<Tooltip class={TOOLTIP_CLASS}>
          <Text class="text-xs font-mono text-popover-foreground max-w-96">{projectPath()}</Text>
        </Tooltip>}>
          <Text class="text-sm text-foreground font-semibold truncate px-2 pb-2">{root().name}</Text>
        </View>
        {sections.map(s => <Button testID={"project-nav-" + s} selected={section()===s} disabled={busy()} class={"h-6 px-2 justify-center rounded-md " + (section() === s ? "bg-background" : "hover:bg-background/60")} onPress={() => switchTo(s)}>
          <Text class="text-foreground text-xs font-medium">{sectionTitle(s)}</Text>
        </Button>)}
      </View> : null}
      <View class="flex-1 min-w-0">
        <View class="flex-row items-center px-4 py-2">
          {frame.compact() ? <SettingsSectionPicker id="project" value={section()} disabled={busy()} label={settings().navAria}
            choices={sections.map(id=>({id,label:sectionTitle(id),select:()=>switchTo(id)}))}/> :
            <Text class="text-sm text-foreground font-medium">{sectionTitle(section())}</Text>}
        </View>
        <Scroll class="flex-1" contentClass="p-4">
          <View class="border-t border-divider pt-4 gap-3">
            {section() === "General" ? <>
              <Text class="text-xs font-medium text-foreground">{settings().nameLabel}</Text>
              <View class="flex-row gap-2">
                <Input testID="project-name" accessibilityLabel={settings().nameAria} class={field + " flex-1 max-w-xs"} value={name()}
                  disabled={busy() || !canManage()} onChange={e => {name.set(e.value); notice.set(""); error.set("");}} onSubmit={rename} />
                <Button testID="project-rename" accessibilityLabel={settings().renameAria} class={smallButton} disabled={busy() || !canManage() || !changed()} onPress={rename}><Text class="text-foreground text-xs">{settings().renameCta}</Text></Button>
              </View>
              {editor()?.roster() && !canManage() ? <Text class="text-xs text-muted-foreground">{settings().cannotRename}</Text> : null}
              {editor() ? <OwnerSection store={store} editor={editor()!} busy={busy()} run={run}/> : null}
              <View class="gap-2 border-t border-divider pt-4">
                <Text class={SECTION_LABEL}>{deletion().heading}</Text>
                <Text class="text-xs text-muted-foreground">{(editor() ? deletion().leadOrg : deletion().leadLocal)
                  .replace(/{{(name|workspace)}}/g,(_,key)=>key==="name"?root().name:workspace()?.name??"")}</Text>
                <Button testID="project-delete" accessibilityLabel={deletion().ctaAria} disabled={busy() || !canManage()} class={smallButton + " self-start"} onPress={removeAll}><Text class="text-destructive text-xs">{deletion().cta}</Text></Button>
                {editor()?.roster() && !canManage() ? <Text class="text-xs text-muted-foreground">{deletion().cannotDelete}</Text> : null}
              </View>
            </> : section() === "Permissions" ? editor() ? <ProjectPermissions store={store} editor={editor()!} busy={busy()} run={run}/> :
              <Text class="text-sm text-muted-foreground">{settings().localPermissions}</Text> : <>
              <View class="gap-1">
                <Text class={SECTION_LABEL}>{labels().foldersLabel}</Text>
                <Text class="text-xs text-muted-foreground">{labels().foldersLead}</Text>
              </View>
              {localProject() ? <>
                <Text class="text-xs font-medium text-foreground">{labels().thisMachine.replace("{{machine}}",()=>hostName(root().machineId || "local"))}</Text>
                <View class="gap-1">{hereFolders().map(folder =>
                  <View class="flex-row items-center gap-2 h-7 bg-accent px-2 rounded-md">
                    <Icon name="folder" size={14} />
                    {folderLabel(folder)}
                    {!folder.parentProjectId ? <Text class="text-muted-foreground text-xs">{labels().rootFolder}</Text> : null}
                    {local() && entry().folders.length > 1 ? <Button testID={"unfile-" + folder.projectId} class={ICON_BTN_24} disabled={busy()} accessibilityLabel={labels().unfileAria.replace("{{path}}",()=>folder.path??"")}
                      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{labels().unfile}</Text></Tooltip>}
                      onPress={() => remove(folder,true)}><Icon name="folderOpen" size={13}/></Button> : null}
                    {local() ? <Button testID={"remove-folder-"+folder.projectId} class={ICON_BTN_24} disabled={busy()} accessibilityLabel={labels().removeAria.replace("{{path}}",()=>folder.path??"")}
                      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{labels().remove}</Text></Tooltip>}
                      onPress={() => remove(folder,false)}><Icon name="x" size={13}/></Button>:null}
                  </View>
                )}</View>
                {local()?<>
                <FolderAdder store={store} destination={path.key()} value={path()} change={p => path.set(p)} add={add} busy={busy()} />
                <Button testID="choose-detected" disabled={busy()} class="flex-row gap-2 items-center px-3 h-8 rounded-md hover:bg-accent self-start" onPress={() => switchTo("add")}>
                  <Icon name="folderOpen" size={14} /><Text class="text-xs text-foreground font-medium">{labels().detectedCta}</Text>
                </Button>
                </>:null}
              </> : null}
              {editor() && !editor()!.roster() ? <ProjectAccessStatus store={store} editor={editor()!}/> : null}
              {editor() ? <View class="gap-2">
                {editor()!.access().canWrite?<ProjectMachine store={store} workspaceId={workspaceId} machine={machine()} offlineName={chosen() && !machine() ? hostName(chosen()) : undefined} disabled={busy()} choose={id => chosen.set(id)} />:null}
                {here()?<>
                <View class="flex-row items-center gap-2">
                  <Text class="text-xs font-medium text-foreground shrink truncate">{labels().thisMachine.replace("{{machine}}",()=>hostName(here()!))}</Text>
                  {!machine()?<Text class="text-xs text-muted-foreground">{labels().machineOffline}</Text>:null}
                </View>
                {hereFolders().length?<View class="gap-1" accessibilityLabel={labels().hereListAria}>
                  {hereFolders().map(f=>sharedRow(f,true))}
                </View>:<Text class="text-muted-foreground text-xs">{labels().noFoldersHere}</Text>}
                </>:null}
                {editor()!.access().canWrite?<FolderAdder store={store} destination={path.key()} remote={machine() ? {store,machine:machine()!} : null} value={path()} change={p => { if (!chosen() && machine()) chosen.set(machine()!.machineId); path.set(p); }} add={add} busy={busy() || !canEditMachine()} />:null}
              </View> : null}
              <Text class="text-foreground text-xs font-medium">{labels().otherMachines}</Text>
              {!elsewhere().length ? <Text class="text-muted-foreground text-xs">{labels().noOtherMachines}</Text>:<>
                {elsewhere().map(([id,folders])=><View class="gap-1" accessibilityLabel={labels().machineGroupAria.replace("{{machine}}",()=>hostName(id))}>
                  <View class="flex-row items-center gap-2">
                    <Text class="text-xs text-foreground font-medium">{hostName(id)}</Text>
                    {!online().some(m=>m.machineId===id)?<Text class="text-xs text-muted-foreground">{labels().machineOffline}</Text>:null}
                  </View>
                  {folders.map(f=>sharedRow(f,false))}
                </View>)}
                {editor()?.access().canWrite ? <Text class="text-xs text-muted-foreground">{creationLabels(store).otherMachines}</Text>:null}
              </>}
            </>}
            {notice() ? <Text class="text-xs text-muted-foreground">{notice()}</Text> : null}
          </View>
        </Scroll>
      </View>
    </View>}
    {move.pending() ? <MoveFolderConfirm labels={project().moveFolder} move={move}/> : null}
    {confirm() ? <View class="p-3 border-t border-divider gap-2">
      <Text class="text-sm text-foreground">{confirm()?.text()}</Text>
      <View class="flex-row gap-2 justify-end">
        <Button class={smallButton} onPress={() => confirm.set(null)}><Text class="text-xs text-foreground">{labels().cancel}</Text></Button>
        <Button testID="confirm-project-change" class={smallButton} onPress={() => void run(confirm()!.run)}><Text class="text-xs text-foreground">{confirm()?.label()}</Text></Button>
      </View>
    </View> : null}
    {!detecting && error() ? <Text class="p-3 text-destructive text-xs">{error()}</Text> : null}
  </Dialog>;
  return <>{choosing() ? dialog(true) : dialog(false)}</>;
}
