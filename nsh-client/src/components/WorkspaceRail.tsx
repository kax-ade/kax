import { computed, effect, keymap, Scroll, signal, Text, View } from "nsh";
import { holdWorkspaceShortcuts, keyLabel, shortcut, workspaceShortcutsBlocked } from "../keybindings";
import { currentWindow } from "nsh/desktop";
import { Button, Dialog, Tooltip } from "nsh/base";
import { commonCatalog, notificationCatalog, sidebarCatalog } from "../locale";
import { WorkspaceDialog } from "./WorkspaceDialog";
import { ServerMenu } from "./ServerMenu";
import { initials } from "../../../packages/client/src/lib/initials";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { ICON_BTN_24, TOOLTIP_CLASS } from "../ui/tokens";

function RailTooltip(props: { label: string }) {
  return (
    <Tooltip placement="right" offset={8} class={TOOLTIP_CLASS}>
      <Text class="text-popover-foreground text-xs">{props.label}</Text>
    </Tooltip>
  );
}

/** The rail switches workspaces. Machine selection stays in the sidebar. */
export function WorkspaceRail(props: { store: KaxStore }) {
  const { store } = props;
  const rail=()=>sidebarCatalog(store.settings().locale).project.workspaceRail;
  const failed=signal<string|null>(null);
  const inboxOpen = signal<boolean>(false);
  const adding = signal(false);
  // Startup publishes settings several times. Keep pressed and focused rail
  // controls mounted unless the rail's own visibility changes.
  const autoHide = computed(() => store.settings().railAutoHide);
  const revealed = signal(false);
  const hovered = signal(false);
  const focused = signal(false);
  const serversOpen = signal(false);
  const held = () => inboxOpen() || adding() || serversOpen();
  effect(()=>{if (held()) return holdWorkspaceShortcuts(store);});
  const visible = computed(() => !autoHide() || revealed() || held());
  const hide = () => {
    revealed.set(false);
    hovered.set(false);
    focused.set(false);
  };
  const toggle = () => {
    store.updateSettings({ railAutoHide: !autoHide() });
    hide();
  };
  const enter = () => {
    hovered.set(true);
    revealed.set(true);
  };
  const leave = () => hovered.set(false);
  const pinTitle = () => autoHide() ? rail().keepRailOpenTitle : rail().autoHideRailTitle;
  effect(() => {
    if (!workspaceShortcutsBlocked(store)) return keymap.bind(shortcut(store.settings(),"toggleRailAutoHide"),toggle,{when:"always"});
  });
  effect(() => {
    if (!autoHide() || !revealed() || held() || focused() || hovered()) return;
    const timer = setTimeout(hide, 300);
    return () => clearTimeout(timer);
  });
  effect(() => {
    if (!autoHide() || !revealed() || held()) return;
    if (focused()) return keymap.bind("escape", hide, { when: "always", forFocus: true });
    return currentWindow()?.on("focusChange", ({ focused: active }) => {
      if (!active) hide();
    });
  });

  const isLocalSelected = () =>
    !store.shared.selected() && (store.machineFilter() === "all" || store.machineFilter() === "local");

  const remote = () => store.settings().remoteFeaturesExperiment;
  const hasRemote = () => remote() && (store.shared.workspaces().length > 0 || store.relayState() === "connected");
  effect(()=>{
    if (!remote()) {
      adding.set(false);
      serversOpen.set(false);
    }
  });

  const inbox=store.inbox;
  const t=()=>notificationCatalog(store.settings().locale);
  const openInbox=()=>{
    failed.set(null);
    inbox.mark(inbox.rows().filter(e=>!e.waiting));
    inboxOpen.set(true);
  };

  const content=computed(()=>visible() ? (
    <View
      testID="workspace-rail" role="navigation" accessibilityLabel={rail().navAria}
      class={autoHide()
        ? "absolute left-1.5 top-10 bottom-1.5 w-[60px] bg-card/95 rounded-lg shadow-lg py-2 flex-col items-center justify-between"
        : "w-[60px] bg-transparent py-2 flex-col items-center justify-between"}
      style={{ zIndex: 30 }}
      onMouseEnter={enter}
      onMouseLeave={leave}
      onFocusIn={() => focused.set(true)}
      onFocusOut={() => focused.set(false)}
      desktop={{ windowDrag: true }}
    >
      {/* Top: Local workspace + optional remote workspaces stack */}
      <View class="w-full min-h-0 shrink flex-col items-center gap-1">
        <View class="relative w-full shrink-0 items-center justify-center">
          {isLocalSelected() ? (
            <View class="absolute left-0 top-1.5 h-7 w-0.5 rounded-r bg-primary-ink" />
          ) : null}
          <Button
            testID="rail-local-btn"
            accessibilityLabel={rail().localAria}
            selected={isLocalSelected()}
            tooltip={<RailTooltip label={rail().localTitle} />}
            class={
              isLocalSelected()
                ? "w-10 h-10 rounded-full bg-accent hover:bg-row-selected items-center justify-center"
                : "w-10 h-10 rounded-full bg-background hover:bg-accent items-center justify-center"
            }
            onPress={() => {
              store.switchWorkspace("local");
              store.closeWorkspacePage();
            }}
          >
            <Icon
              name="monitor"
              size={16}
              tone={isLocalSelected() ? "foreground" : "muted"}
            />
          </Button>
        </View>

        {hasRemote() ? (
          <>
            <View class="my-1.5 h-[1px] w-8 shrink-0 bg-accent" />
            <Scroll testID="rail-workspaces" class="w-full min-h-0 shrink" contentClass="items-center gap-1">
              {store.shared.workspaces().map((workspace) => {
                const active = () => store.shared.selected() === workspace.workspaceId;
                return (
                  <View class="relative w-full shrink-0 items-center justify-center">
                    {active() ? (
                      <View class="absolute left-0 top-1.5 h-7 w-0.5 rounded-r bg-primary-ink" />
                    ) : null}
                    <Button
                      testID={"rail-workspace-"+workspace.workspaceId}
                      selected={active()}
                      accessibilityLabel={workspace.name}
                      tooltip={<RailTooltip label={workspace.name} />}
                      class={
                        active()
                          ? "w-10 h-10 rounded-full bg-accent hover:bg-row-selected items-center justify-center"
                          : "w-10 h-10 rounded-full bg-background hover:bg-accent items-center justify-center"
                      }
                      onPress={() => store.switchWorkspace("all", workspace.workspaceId)}
                    >
                      <Text
                        class={
                          active()
                            ? "text-foreground text-[11px] font-semibold"
                            : "text-muted-foreground text-[11px] font-semibold"
                        }
                      >
                        {initials(workspace.name)}
                      </Text>
                    </Button>
                  </View>
                );
              })}
            </Scroll>
          </>
        ) : null}
        {remote()?<View class="pt-2 shrink-0 items-center">
          <Button
            testID="rail-fleet-btn"
            accessibilityLabel={rail().addWorkspaceAria}
            tooltip={<RailTooltip label={rail().addWorkspaceTitle} />}
            class="w-9 h-9 rounded-full bg-accent hover:bg-row-selected items-center justify-center"
            onPress={() => adding.set(true)}
          >
            <Icon name="plus" size={16} tone="muted" />
          </Button>
        </View>:null}
        {remote() && adding() ? <WorkspaceDialog store={store} close={() => adding.set(false)} /> : null}
      </View>

      <View class="w-full shrink-0 flex-col items-center gap-1 pt-2">
        <Button testID="rail-approvals-btn" accessibilityLabel={t().inboxAria.replace("{{count}}",String(inbox.count()))}
          tooltip={<RailTooltip label={t().inbox}/>} class="w-9 h-9 rounded-lg hover:bg-accent items-center justify-center" onPress={openInbox}>
          <Icon name="bell" size={16}/>
          {inbox.count()?<View class="absolute right-0 top-0 rounded-full bg-primary px-1">
            <Text class="text-[10px] text-primary-foreground font-bold">{inbox.count()>99?"99+":String(inbox.count())}</Text>
          </View>:null}
        </Button>
        {inboxOpen()?<Dialog open accessibilityLabel={t().inbox} onOpenChange={e=>inboxOpen.set(e.open)}
          backdropClass="bg-black/50" class="m-auto w-[576px] max-w-[92%] max-h-[80%] rounded-xl bg-background p-5 gap-3">
          <View class="flex-row items-center gap-2">
            <Text class="flex-1 text-base font-semibold text-foreground">{t().inbox}</Text>
            <Button testID="inbox-settings-btn" accessibilityLabel={sidebarCatalog(store.settings().locale).inboxSettings} class={ICON_BTN_24}
              onPress={()=>{inboxOpen.set(false);store.openSettings("notifications");}}><Icon name="settings" size={14}/></Button>
            <Button testID="inbox-close" accessibilityLabel={commonCatalog(store.settings().locale).window.close} class={ICON_BTN_24}
              onPress={()=>inboxOpen.set(false)}><Icon name="x" size={14}/></Button>
          </View>
          <Text class="text-sm text-muted-foreground">{t().inboxDescription}</Text>
          <View class="flex-row gap-3">
            <Button testID="inbox-mark" onPress={()=>{failed.set(null);inbox.mark(inbox.rows());}}><Text class="text-xs text-muted-foreground">{t().markRead}</Text></Button>
            <Button testID="inbox-clear" onPress={()=>{failed.set(null);inbox.clear();}}><Text class="text-xs text-muted-foreground">{t().clearRead}</Text></Button>
          </View>
          {failed() && inbox.rows().some(row=>row.id===failed())?<Text role="alert" class="text-sm text-destructive">{t().openFailed}</Text>:null}
          {!inbox.rows().length?<Text class="py-8 text-center text-sm text-muted-foreground">{t().empty}</Text>:
            <Scroll class="shrink max-h-[440px]" contentClass="gap-2">
              {inbox.rows().map(row=><Button class="rounded-lg p-3 bg-card hover:bg-accent gap-1" onPress={()=>{
                failed.set(null);
                if (!store.openNotification(row.id)) {failed.set(row.id);return;}
                inboxOpen.set(false);
              }}>
                <View class="flex-row flex-wrap gap-2 items-center">
                  <Text class="text-sm font-medium text-foreground">{row.title}</Text>
                  {row.waiting || !inbox.read().has(row.id)?<Text class="text-xs text-primary-ink">{row.waiting?t().waiting:t().unread}</Text>:null}
                </View>
                <Text class="text-xs text-foreground">{row.body}</Text>
                {row.at?<Text class="text-xs text-muted-foreground">{new Date(row.at).toLocaleString()}</Text>:null}
              </Button>)}
            </Scroll>}
        </Dialog>:null}

        {remote()?<ServerMenu store={store} hold={open => serversOpen.set(open)} />:null}
        <View class="my-1.5 h-[1px] w-8 shrink-0 bg-accent" />
        <Button
          testID="rail-pin"
          accessibilityLabel={autoHide() ? rail().keepRailOpenAria : rail().autoHideRailAria}
          tooltip={<RailTooltip label={pinTitle() + " (" + keyLabel(store.settings(),"toggleRailAutoHide") + ")"} />}
          class="w-9 h-9 rounded-lg hover:bg-accent items-center justify-center"
          onPress={toggle}
        >
          <Icon name={autoHide() ? "pin" : "pinOff"} size={16} tone="muted" />
        </Button>
        <Button
          testID="rail-settings-btn"
          accessibilityLabel={rail().settingsAria}
          tooltip={<RailTooltip label={rail().settingsTitle} />}
          class={
            store.settingsOpen()
              ? "w-9 h-9 rounded-lg bg-accent items-center justify-center"
              : "w-9 h-9 rounded-lg hover:bg-accent items-center justify-center"
          }
          onPress={() => store.openSettings("appearance")}
        >
          <Icon
            name="settings"
            size={16}
            tone={store.settingsOpen() ? "foreground" : "muted"}
          />
        </Button>
      </View>
    </View>
    ) : null);
  return <>
    {autoHide() ? (
      <View testID="rail-edge" class="absolute left-0 top-10 bottom-0 w-1.5"
        style={{ zIndex: 30 }} onMouseEnter={enter} onMouseLeave={leave} />
    ) : null}
    {content()}
  </>;
}
