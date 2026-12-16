import { PluginFailures } from "./PluginFailures";
import { PluginSettingsForm } from "./PluginSettingsForm";
import { sidebarCatalog } from "../../locale";
import { computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { workspace } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import { DEFAULT_INSTALLED_PLUGINS } from "../../../../packages/client/src/plugins/corePlugins";
import { Button, Menu, MenuItem, Tooltip } from "nsh/base";
import { REMOTE_FILES_ID } from "../../../../packages/client/src/plugins/remoteFilesEditor";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { filesChooser } from "../PluginFiles";
import { petId,petInstalled,petShown,togglePet } from "../DesktopPet";
import { Input } from "../../ui/Input";
import type { KaxStore } from "../../store";
import { packageActions } from "../../pluginInstall";
import { PluginInstallDialog, PackageSources } from "./PluginInstallDialog";
import { catalogUpdates } from "../../catalog";
import type { MachinePluginState } from "../../types";
import { Icon } from "../../ui/icons";
import { PluginIcon } from "../../ui/PluginIcon";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS, TOOLTIP_CLASS, EYEBROW, PAGE_TITLE, SECTION_LABEL } from "../../ui/tokens";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function lifecycleTone(plugin: MachinePluginState): { bg: string; text: string } {
  const st = (plugin.lifecycleState || "").toLowerCase();
  if (!plugin.enabled || st === "disabled") {
    return { bg: "bg-muted", text: "text-muted-foreground" };
  }
  if (st === "active" || st === "running") {
    return { bg: "bg-ok/15", text: "text-ok" };
  }
  if (st === "error" || st === "failed" || (plugin.blocked && plugin.blocked.length > 0)) {
    return { bg: "bg-destructive/15", text: "text-destructive" };
  }
  return { bg: "bg-accent", text: "text-primary-ink" };
}

/**
 * Mirrors `packages/client/src/components/workspacePages/PluginStorePage.tsx`:
 * Searchable daemon plugin roster + contribution-kind filter pills + local `.nshpkg`
 * native UI extension inventory.
 */
export function PluginStorePage(props: { store: KaxStore }) {
  const { store } = props;
  const t=workspace.pluginStore;
  const catalog=store.catalog;
  const icons=new Map<string,string>();
  const refreshIcons=signal(0);
  let base="";
  effect(()=>{
    const next=catalog.url();
    if (next===base) return;
    base=next;
    untracked(()=>void catalog.check());
  });
  const search = signal("");
  const chosen = store.pluginStoreMachine;
  const local = () => store.daemonInfo()?.machineId || "local";
  const machines = computed(() => [...new Set([local(), ...store.remoteMachines().map(m => m.machineId)])]);
  const machine = computed(() => {
    const ids = machines();
    return [chosen(), store.machineFilter(), store.activeSession()?.machineId].find(id => id && ids.includes(id)) || local();
  });
  const config=signal("");
  const route=()=>machine()===local()?"local":"relay";
  const configKey=(id:string)=>JSON.stringify([route(),machine(),store.pluginContext(route()),id]);
  const machineName = () => store.machineDisplayName(machine());
  const actions = packageActions(store,machine,local);
  const studios=computed(()=>store.studioTargets(machine()));
  const {targets,open:openFiles,Picker}=filesChooser(store,"store",machine,actions.switchingBlocked);
  const pinLabel=()=>store.filesPinned(machine())?session.chatList.unpinPlugin:session.chatList.pinPlugin;
  const kind = signal("all");
  const installedOnly = signal(false);
  const officialOnly = signal(false);
  const kinds: Record<string,string> = {
    agentProvider:t.kindAgentProvider, editor:t.kindEditor, panelView:t.kindPanelView,
    panelSection:t.kindPanelSection, widget:t.kindWidget, theme:t.kindTheme, service:t.kindService,
  };
  const roster = computed(() => {
    const rows = Object.hasOwn(store.machinePlugins(),machine()) ? store.machinePlugins()[machine()]! : [];
    return [...new Map(rows.map(row => [row.manifest.id,row])).values()];
  });
  const available = computed(() => Object.keys(kinds).filter(k =>
    roster().some(row => row.manifest.contributions?.some(c => c.kind === k))));
  const activeKind = () => available().includes(kind()) ? kind() : "all";
  const entries = computed(() => {
    const snapshot = catalog.snapshot();
    return new Map((snapshot?.ok ? snapshot.entries : []).map(entry => [entry.id,entry]));
  });
  const installed = computed(() => new Set(store.settings().installedPlugins));
  const updates = computed(()=>catalogUpdates(roster(),[...entries().values()],actions.daemonVersion()));
  const official = (id:string) => (roster().some(p=>p.manifest.id===id) && DEFAULT_INSTALLED_PLUGINS.includes(id)) ||
    (id.startsWith("kax.") && entries().get(id)?.publisher === "kax");
  const allIds = computed(() => [...new Set([...roster().map(row => row.manifest.id), ...entries().keys()])]);
  const eligible = (id:string) => (!installedOnly() || installed().has(id)) && (!officialOnly() || official(id));
  const needle = () => search().trim().toLocaleLowerCase();
  const filteredEntries = computed(() => roster().filter(({manifest:m}) => {
    const cs = m.contributions ?? [];
    if (!eligible(m.id) || (activeKind() !== "all" && !cs.some(c => c.kind === activeKind()))) return false;
    return [m.name,m.id,m.description,entries().get(m.id)?.publisher,
      ...cs.flatMap(c => [c.title,c.label,c.kind && kinds[c.kind]])].join("\n").toLocaleLowerCase().includes(needle());
  }));
  const loading = () => catalog.loading() === catalog.url();
  const problem = () => {
    const s = catalog.snapshot();
    return s && !s.ok ? s.error.message : "";
  };
  const matches = computed(() => {
    if (activeKind() !== "all") return [];
    const known = new Set(roster().map(p => p.manifest.id));
    return [...entries().values()].filter(e => !known.has(e.id) && eligible(e.id)
      && [e.id,e.displayName,e.publisher,e.description].join("\n").toLocaleLowerCase().includes(needle()));
  });
  function pill(id:string,label:()=>string,selected:()=>boolean,press:()=>void) {
    return <Button testID={"plugin-"+id} onPress={press}
      class={"px-3 py-1 rounded-full border "+(selected()?"bg-foreground border-foreground":"border-border hover:bg-row-hover")}>
      <Text class={"text-xs "+(selected()?"text-background":"text-foreground")}>{label()}</Text>
    </Button>;
  }
  const inventory = () => store.localPluginInventory();

  return (
    <Scroll class="flex-1 bg-background" contentClass="p-6 items-center">
      <View class="w-full max-w-3xl gap-5">
        <View class="flex-row items-center justify-between gap-3">
          <View class="gap-0.5">
            <Text class={PAGE_TITLE}>{t.title}</Text>
          </View>
          <Button
            testID="plugin-store-refresh-btn"
            class="px-2.5 py-1.5 rounded-md bg-card border border-border hover:bg-row-hover flex-row items-center gap-1.5"
            onPress={() => {
              icons.clear();
              refreshIcons.set(refreshIcons()+1);
              store.refreshPlugins();
              void catalog.check(true);
            }}
          >
            <Icon name="refresh" size={13} tone="muted" />
            <Text class="text-foreground text-xs">Refresh</Text>
          </Button>
        </View>

        <View class="gap-2">
          <Text class="text-sm text-muted-foreground">{t.lead.replace("{{machine}}",machineName)}</Text>
          {machines().length>1?<View class="flex-row gap-2 items-center">
            <Text class="text-xs text-muted-foreground">{t.machinePicker}</Text>
            <Menu placement="bottom" popupClass={MENU_POPUP_CLASS+" w-56"}
              trigger={<Button testID="plugin-machine" accessibilityLabel={t.machinePickerAria}
                class="flex-row gap-2 items-center px-3 py-1 border border-border rounded-md">
                <Text class="text-xs text-foreground">{machineName()}</Text><Icon name="chevronDown" size={12}/>
              </Button>}>
              {machines().map(id=><MenuItem testID={"plugin-machine-"+id} class={MENU_ITEM_CLASS} onSelect={()=>chosen.set(id)}>
                <Text class="text-xs text-popover-foreground">{store.machineDisplayName(id)}</Text>
              </MenuItem>)}
            </Menu>
          </View>:null}
          {store.searchOffline(machine()===local()?"local":"relay",machine())?
            <Text class="text-xs text-muted-foreground">{t.offline.replace("{{machine}}",machineName)}</Text>:null}
        </View>
        <PackageSources actions={actions} local={machine()===local()}/>
        {actions.prompt()?<PluginInstallDialog actions={actions} name={machineName()}/>:null}
        <Picker/>
        <View class="flex-row flex-wrap gap-1.5">
          {["all",...available()].map(k=>pill("kind-"+k,()=>k==="all"?t.filterAll:kinds[k]!,()=>activeKind()===k,()=>kind.set(k)))}
          {pill("installed",()=>t.installed+" · "+allIds().filter(id=>installed().has(id)).length,installedOnly,()=>installedOnly.set(!installedOnly()))}
          {pill("official",()=>t.official+" · "+allIds().filter(official).length,officialOnly,()=>officialOnly.set(!officialOnly()))}
        </View>
        <View class="gap-2">
          <View class="flex-row items-center gap-2 px-3 py-1.5 rounded-lg bg-card border border-input/60">
            <Icon name="search" size={14} tone="muted" />
            <Input
              testID="plugin-store-search-input"
              class="flex-1 bg-transparent text-foreground text-sm"
              placeholder={t.searchPlaceholder} accessibilityLabel={t.searchPlaceholder}
              value={search()}
              onChange={(e) => search.set(e.value)}
            />
          </View>

        </View>
        <View class="gap-2">
          {loading()?<Text class="text-sm text-muted-foreground">{t.catalogLoading}</Text>:
            problem()?<View tooltip={<Tooltip class={TOOLTIP_CLASS}>
              <Text class="text-xs text-popover-foreground">{problem()}</Text>
            </Tooltip>}><Text class="text-sm text-muted-foreground">{t.catalogUnreachable}</Text></View>:null}
          {!loading() && !matches().length && !filteredEntries().length?
            needle() || installedOnly() || officialOnly() || activeKind()!=="all" ?
            <View class="gap-2 items-center py-4">
              <Text class="text-sm text-muted-foreground">{needle()?t.noMatches.replace("{{query}}",()=>search().trim()):t.noMatchesKind}</Text>
              <Button testID="plugin-clear" class="border border-border rounded-md px-3 py-1" onPress={()=>{
                search.set("");kind.set("all");installedOnly.set(false);officialOnly.set(false);
              }}><Text class="text-xs text-foreground">{t.clearFilters}</Text></Button>
            </View>:problem()?null:<Text class="text-sm text-muted-foreground">{t.catalogEmpty}</Text>:null}
          {filteredEntries().map(plugin => {
              const id=plugin.manifest.id;
              const added=()=>installed().has(id);
              const bundled=plugin.installed?.source==="bundled";
              const enabled=()=>actions.enabled(plugin) && (added() || !plugin.manifest.contributions?.some(c=>c.kind==="theme"));
              const tone=()=>lifecycleTone({...plugin,enabled:enabled()});
              const contribKinds = Array.from(
                new Set(
                  (plugin.manifest.contributions ?? [])
                    .map((c) => c.kind)
                    .filter((k): k is string => Boolean(k)),
                ),
              );
              return (
                <View
                  testID={`plugin-store-card-${plugin.manifest.id}`}
                  class="p-3.5 rounded-lg bg-card border border-border gap-1.5"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <PluginIcon manifest={plugin.manifest} store={store} file={plugin.iconFile} machine={machine()}
                      cache={icons} refresh={refreshIcons}/>
                    <View class="flex-row items-center gap-2 flex-1">
                      <Text class="text-foreground text-sm font-semibold truncate">
                        {plugin.manifest.name || plugin.manifest.id}
                      </Text>
                      <Text class="text-muted-foreground text-[11px] font-mono">
                        {`v${plugin.manifest.version}`}
                      </Text>
                    </View>
                    <View class={`px-2 py-0.5 rounded ${tone().bg}`}>
                      <Text class={`text-[11px] font-medium ${tone().text}`}>
                        {enabled() ? plugin.lifecycleState || "enabled" : "disabled"}
                      </Text>
                    </View>
                  </View>

                  {plugin.manifest.description ? (
                    <Text class="text-muted-foreground text-xs">{plugin.manifest.description}</Text>
                  ) : null}

                  <View class="flex-row flex-wrap items-center gap-1.5 pt-0.5">
                    <View class="px-1.5 py-0.5 rounded bg-muted">
                      <Text class="text-muted-foreground text-[11px] font-mono">
                        {plugin.manifest.id}
                      </Text>
                    </View>
                    <View class="px-1.5 py-0.5 rounded bg-accent">
                      <Text class="text-muted-foreground text-[11px]">
                        {machineName()}
                      </Text>
                    </View>
                    {official(plugin.manifest.id)?<Text class="text-xs text-primary-ink">{t.official}</Text>:null}
                    {installed().has(plugin.manifest.id)?<Text class="text-xs text-muted-foreground">{t.installed}</Text>:null}
                    {contribKinds.map((kind) => (
                      <View class="px-1.5 py-0.5 rounded bg-accent">
                        <Text class="text-primary-ink text-[11px]">{kind}</Text>
                      </View>
                    ))}
                  </View>

                  {plugin.blocked && plugin.blocked.length > 0 ? (
                    <Text class="text-destructive text-xs">
                      {`Blocked: ${plugin.blocked.join(", ")}`}
                    </Text>
                  ) : null}
                  {plugin.question?<Text class="text-xs text-foreground">
                    {t.permissions+": "+(plugin.manifest.permissions?.join(", ") || t.permissionsNone)}
                  </Text>:null}
                  <View class="flex-row flex-wrap gap-2">
                    {added() && enabled() ? plugin.manifest.contributions?.map(c=>{
                      if(c.kind!=="theme" || !c.id)return null;
                      const theme=store.palette.offered(id,c.id);
                      if(!theme)return null;
                      const applied=()=>store.palette.active().id===theme.id;
                      return <Button testID={"apply-theme-"+theme.id} class="h-7 justify-center rounded border border-input px-2.5 hover:bg-accent"
                        accessibilityLabel={t.applyThemeAria.replace("{{theme}}",()=>theme.name)}
                        disabled={applied()} onPress={()=>store.updateSettings({themePreset:theme.id,
                          fonts:{...store.settings().fonts,...theme.fonts}})}>
                        <Text class="text-xs text-foreground">{applied()?t.themeApplied:t.applyTheme}</Text>
                      </Button>;
                    }):null}
                    {id===petId && petInstalled(store) && enabled()?<Button testID="plugin-pet-visible"
                      role="checkbox" accessibilityState={{checked:petShown(store)}} disabled={actions.switchingBlocked()}
                      class="flex-row items-center gap-2 h-7" onPress={()=>togglePet(store)}>
                      <Icon name={petShown(store)?"check":"circle"} size={14}/>
                      <Text class="text-xs text-foreground">Desktop Pet</Text>
                    </Button>:null}
                    {id==="kax.ui-studio" && added() && enabled()?studios().map(tab=>
                      <Button testID={"open-studio-"+tab.root} disabled={actions.switchingBlocked()}
                        class="rounded-full px-3 h-7 justify-center bg-primary disabled:opacity-50"
                        onPress={()=>store.openStudio(tab)}>
                        <Text class="text-xs text-primary-foreground truncate">{studios().length>1?t.open+" · "+tab.root:t.open}</Text>
                      </Button>):null}
                    {id==="kax.gear-zero-sync" && added() && enabled()?store.syncTargets().filter(tab=>tab.machineId===machine()).map(tab=>
                      <Button testID={"open-sync-"+tab.root} disabled={actions.switchingBlocked()}
                        class="rounded-full px-3 h-7 justify-center bg-primary disabled:opacity-50"
                        onPress={()=>store.openSync(tab)}>
                        <Text class="text-xs text-primary-foreground truncate">{store.syncTargets().length>1?t.open+" · "+tab.root:t.open}</Text>
                      </Button>):null}
                    {id===REMOTE_FILES_ID && store.filesEditor(machine())?<Button testID="plugin-open-files"
                      accessibilityLabel={t.openAria.replace("{{plugin}}",()=>store.filesEditor(machine())?.title || plugin.manifest.name)}
                      class="rounded-full px-3 h-7 justify-center bg-primary disabled:opacity-50"
                      disabled={actions.switchingBlocked() || !targets().length} onPress={openFiles}>
                      <Text class="text-xs text-primary-foreground">{t.open}</Text>
                    </Button>:null}
                    {id===REMOTE_FILES_ID && (store.filesPinned(machine()) || store.projectFilesEditor(machine()))?<Button testID="plugin-pin-files"
                      accessibilityLabel={pinLabel()} disabled={actions.switchingBlocked() || (machine()==="local" && !store.daemonInfo()?.machineId)}
                      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{pinLabel()}</Text></Tooltip>}
                      class="rounded-full w-7 h-7 items-center justify-center bg-accent disabled:opacity-50"
                      onPress={()=>store.setFilesPinned(machine(),!store.filesPinned(machine()))}>
                      <Icon name={store.filesPinned(machine())?"pinOff":"pin"} size={14}/>
                    </Button>:null}
                    {actions.adding(id)?<Text class="text-xs text-muted-foreground" accessibilityLiveRegion="polite"
                      accessibilityLabel={sidebarCatalog(store.settings().locale).workspace.pluginStore.packageAddingAria
                        .replace("{{plugin}}",()=>plugin.manifest.name).replace("{{machine}}",machineName)}>
                      {sidebarCatalog(store.settings().locale).workspace.pluginStore.packageAdding}
                    </Text>:null}
                    {!bundled?<Button testID={(added()?"uninstall-":"install-")+id}
                      class="rounded-full px-3 h-7 justify-center bg-accent disabled:opacity-50"
                      disabled={actions.adding(id) || actions.switchingBlocked() || (!added() && !actions.available(plugin))}
                      onPress={()=>actions.toggle(plugin,!added(),!added())}>
                      <Text class="text-xs text-foreground">{added()?t.uninstall:t.install}</Text>
                    </Button>:null}
                    {bundled || added()?<Button testID={(enabled()?"disable-":"enable-")+id}
                      class="rounded-full px-3 h-7 justify-center bg-accent disabled:opacity-50"
                      disabled={actions.adding(id) || actions.switchingBlocked() || !actions.available(plugin)}
                      onPress={()=>actions.toggle(plugin,!enabled())}>
                      <Text class="text-xs text-foreground">{enabled()?t.disable:t.enable}</Text>
                    </Button>:null}
                  {updates().has(plugin.manifest.id)?<Button testID={"update-"+plugin.manifest.id}
                    class="self-start rounded-full px-3 py-1 bg-primary" disabled={actions.disabled() || actions.adding(id)}
                    onPress={()=>{const u=updates().get(plugin.manifest.id);if (u) void actions.prepare(u.entry);}}>
                    <Text class="text-xs text-primary-foreground">{t.catalogUpdate.replace("{{version}}",updates().get(plugin.manifest.id)?.to??"")}</Text>
                  </Button>:null}
                  </View>
                  {plugin.manifest.settings?.length?<View class="gap-1">
                    <Button testID={"plugin-config-"+id} class="self-start gap-2 flex-row items-center px-2 py-1 rounded hover:bg-accent"
                      onPress={()=>config.set(config()===configKey(id)?"":configKey(id))}>
                      <Icon name={config()===configKey(id)?"chevronDown":"chevronRight"} size={14}/>
                      <Text class="text-xs text-foreground font-medium">{sidebarCatalog(store.settings().locale).workspace.pluginStore.settings}</Text>
                    </Button>
                    {config()===configKey(id)?<PluginSettingsForm store={store} origin={route()} machine={machine()} pluginId={id} fields={plugin.manifest.settings}/>:null}
                  </View>:null}
                  {id===REMOTE_FILES_ID && store.filesEditor(machine()) && !actions.switchingBlocked() && !targets().length?
                    <Text class="text-xs text-muted-foreground">{store.searchOffline(machine()===local()?"local":"relay",machine())?
                      t.refusedOffline:t.refusedNoProject.replace("{{plugin}}",()=>plugin.manifest.name)}</Text>:null}
                </View>
              );
            })}
          {matches().map(entry=><View class="p-3 rounded-md border border-border flex-row items-start gap-3">
            <PluginIcon manifest={{id:entry.id}} store={store} catalogVersion={entry.iconUrl?entry.latest.version:undefined}
              cache={icons} refresh={refreshIcons}/>
            <View class="flex-1 gap-1">
              <View class="flex-row items-center gap-2 flex-wrap">
                <Text class="text-sm text-foreground font-medium">{entry.displayName}</Text>
                <Text class="text-xs text-muted-foreground">{"v"+entry.latest.version}</Text>
                {official(entry.id)?<Text class="text-xs text-primary-ink">{t.official}</Text>:null}
                {installed().has(entry.id)?<Text class="text-xs text-muted-foreground">{t.installed}</Text>:null}
              </View>
              <Text class="text-xs text-muted-foreground">{entry.id+" · "+t.catalogPublisher.replace("{{publisher}}",()=>entry.publisher)}</Text>
              {entry.description?<Text class="text-xs text-muted-foreground">{entry.description}</Text>:null}
              {!actions.compatible(entry)?<Text class="text-xs text-muted-foreground">{t.catalogIncompatible}</Text>:null}
            </View>
            <Button testID={"get-"+entry.id} disabled={actions.disabled() || actions.adding(entry.id) || !actions.compatible(entry)}
              class="rounded-full px-3 py-1 bg-primary disabled:opacity-50" onPress={()=>void actions.prepare(entry)}>
              <Text class="text-xs text-primary-foreground">{t.catalogGet}</Text>
            </Button>
          </View>)}
        </View>
        <PluginFailures actions={actions} store={store} machine={machine()} name={machineName()}/>
        {/* Native UI Packages (.nshpkg) */}
        {machine()===local()?<View class="gap-2 pt-3 border-t border-divider">
          <Text class={SECTION_LABEL}>Native UI Packages (.nshpkg) & Local Disk Inventory</Text>
          <View class="p-3.5 rounded-lg bg-card border border-border gap-2">
            <Text class={EYEBROW}>{inventory().pluginsDir || "~/.kax/plugins"}</Text>
            {inventory().daemonPackages.length === 0 && inventory().nshPackages.length === 0 ? (
              <Text class="text-muted-foreground text-xs">
                No local plugin packages found on disk yet. Place daemon plugins or signed `.nshpkg`
                UI bundles here (`nsh publish` / `nsh verify`).
              </Text>
            ) : (
              <View class="gap-1.5">
                {inventory().daemonPackages.map((pkg) => (
                  <View class="p-2 rounded-md bg-background flex-row items-center justify-between gap-2">
                    <View class="flex-1">
                      <Text class="text-foreground text-xs font-medium truncate">
                        {`${pkg.name} (${pkg.id} v${pkg.version})`}
                      </Text>
                      <Text class="text-muted-foreground text-[11px] font-mono truncate">
                        {pkg.path}
                      </Text>
                    </View>
                    <View
                      class={
                        pkg.hasNativeUiPackage
                          ? "px-2 py-0.5 rounded bg-ok/15"
                          : "px-2 py-0.5 rounded bg-muted"
                      }
                    >
                      <Text
                        class={
                          pkg.hasNativeUiPackage
                            ? "text-ok text-[11px] font-medium"
                            : "text-muted-foreground text-[11px]"
                        }
                      >
                        {pkg.hasNativeUiPackage ? ".nshpkg UI" : "Headless"}
                      </Text>
                    </View>
                  </View>
                ))}
                {inventory().nshPackages.map((pkg) => (
                  <View class="p-2 rounded-md bg-accent flex-row items-center justify-between gap-2">
                    <Text class="text-primary-ink text-xs font-mono truncate flex-1">
                      {pkg.fileName}
                    </Text>
                    <Text class="text-muted-foreground text-[11px] font-mono">
                      {formatBytes(pkg.bytes)}
                    </Text>
                  </View>
                ))}
              </View>
            )}
          </View>
        </View>:null}
      </View>
    </Scroll>
  );
}
