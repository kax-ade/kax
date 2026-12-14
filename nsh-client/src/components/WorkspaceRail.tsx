import { effect, keymap, platform, Scroll, signal, Text, View } from "nsh";
import { currentWindow } from "nsh/desktop";
import { Button, Popover, Tooltip } from "nsh/base";
import { WorkspaceDialog } from "./WorkspaceDialog";
import { ServerMenu } from "./ServerMenu";
import { project } from "../../../packages/client/src/i18n/catalogs/en/project";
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
  const inboxOpen = signal<boolean>(false);
  const adding = signal(false);
  const autoHide = () => store.settings().railAutoHide;
  const revealed = signal(false);
  const hovered = signal(false);
  const focused = signal(false);
  const serversOpen = signal(false);
  const held = () => inboxOpen() || adding() || serversOpen();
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
  const pinTitle = () => autoHide() ? project.workspaceRail.keepRailOpenTitle : project.workspaceRail.autoHideRailTitle;
  const shortcut = platform.os === "macos" ? "Cmd+Alt+B" : "Ctrl+Alt+B";

  effect(() => keymap.bind("mod+alt+b", toggle, { when: "always", overFocused: true }));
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

  const pendingNotifications = () => {
    const out: { sessionId: string; sessionTitle: string; toolName: string; summary: string }[] = [];
    for (const [sid, tr] of Object.entries(store.transcripts())) {
      const sess = store.sessions().find((s) => s.sessionId === sid);
      const title = sess?.title || sess?.name || sid.slice(0, 10);
      for (const a of tr.approvals) {
        out.push({
          sessionId: sid,
          sessionTitle: title,
          toolName: a.toolName,
          summary: a.summary,
        });
      }
    }
    return out;
  };

  return <>
    {autoHide() ? (
      <View testID="rail-edge" class="absolute left-0 top-10 bottom-0 w-1.5"
        style={{ zIndex: 30 }} onMouseEnter={enter} onMouseLeave={leave} />
    ) : null}
    {!autoHide() || revealed() || held() ? (
    <View
      testID="workspace-rail"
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
            accessibilityLabel={project.workspaceRail.localAria}
            selected={isLocalSelected()}
            tooltip={<RailTooltip label="Local" />}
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
            accessibilityLabel={project.workspaceRail.addWorkspaceAria}
            tooltip={<RailTooltip label={project.workspaceRail.addWorkspaceTitle} />}
            class="w-9 h-9 rounded-full bg-accent hover:bg-row-selected items-center justify-center"
            onPress={() => adding.set(true)}
          >
            <Icon name="plus" size={16} tone="muted" />
          </Button>
        </View>:null}
        {remote() && adding() ? <WorkspaceDialog store={store} close={() => adding.set(false)} /> : null}
      </View>

      <View class="w-full shrink-0 flex-col items-center gap-1 pt-2">
        <Popover
          open={inboxOpen()}
          placement="right"
          align="end"
          offset={8}
          popupClass="w-72 rounded-lg bg-popover border border-border shadow-lg overflow-hidden flex-col"
          onOpenChange={(e) => inboxOpen.set(e.open)}
          trigger={
            <Button
              testID="rail-approvals-btn"
              accessibilityLabel="Notifications"
              tooltip={
                <RailTooltip
                  label={
                    store.totalPendingApprovals() > 0
                      ? `${store.totalPendingApprovals()} pending approval(s)`
                      : "Notifications"
                  }
                />
              }
              class={
                store.totalPendingApprovals() > 0
                  ? "w-9 h-9 rounded-lg bg-warn/15 hover:bg-warn/25 items-center justify-center flex-row gap-0.5"
                  : inboxOpen()
                    ? "w-9 h-9 rounded-lg bg-accent items-center justify-center"
                    : "w-9 h-9 rounded-lg hover:bg-accent items-center justify-center"
              }
            >
              <Icon
                name="bell"
                size={16}
                tone={
                  store.totalPendingApprovals() > 0
                    ? "warn"
                    : inboxOpen()
                      ? "foreground"
                      : "muted"
                }
              />
              {store.totalPendingApprovals() > 0 ? (
                <Text class="text-warn text-[10px] font-bold">
                  {`${store.totalPendingApprovals()}`}
                </Text>
              ) : null}
            </Button>
          }
        >
          <View testID="notification-inbox-popover" class="flex-col">
            <View class="px-3 py-2 border-b border-divider flex-row items-center justify-between">
              <Text class="text-popover-foreground text-xs font-semibold">Notifications</Text>
              <Button
                testID="inbox-settings-btn"
                accessibilityLabel="Notification settings"
                class={ICON_BTN_24}
                onPress={() => {
                  inboxOpen.set(false);
                  store.openSettings("notifications");
                }}
              >
                <Icon name="settings" size={13} tone="muted" />
              </Button>
            </View>

            {pendingNotifications().length === 0 ? (
              <View class="p-4 items-center gap-1">
                <Text class="text-popover-foreground text-xs font-medium">
                  You&apos;re all caught up
                </Text>
                <Text class="text-muted-foreground text-[11px] text-center">
                  Pending approval requests and session alerts appear here.
                </Text>
              </View>
            ) : (
              <Scroll class="max-h-[280px]" contentClass="p-1.5 gap-1">
                {pendingNotifications().map((item) => (
                  <Button
                    class="w-full px-2.5 py-2 rounded-md hover:bg-accent flex-col gap-0.5"
                    onPress={() => {
                      inboxOpen.set(false);
                      store.selectSession(item.sessionId);
                    }}
                  >
                    <View class="flex-row items-center justify-between gap-2 w-full">
                      <Text class="text-popover-foreground text-xs font-medium truncate flex-1">
                        {item.sessionTitle}
                      </Text>
                      <Text class="text-warn text-[10px] font-semibold">Approval</Text>
                    </View>
                    <Text class="text-muted-foreground text-[11px] truncate w-full">
                      {`${item.toolName}: ${item.summary}`}
                    </Text>
                  </Button>
                ))}
              </Scroll>
            )}
          </View>
        </Popover>

        {remote()?<ServerMenu store={store} hold={open => serversOpen.set(open)} />:null}
        <View class="my-1.5 h-[1px] w-8 shrink-0 bg-accent" />
        <Button
          testID="rail-pin"
          accessibilityLabel={autoHide() ? project.workspaceRail.keepRailOpenAria : project.workspaceRail.autoHideRailAria}
          tooltip={<RailTooltip label={pinTitle() + " (" + shortcut + ")"} />}
          class="w-9 h-9 rounded-lg hover:bg-accent items-center justify-center"
          onPress={toggle}
        >
          <Icon name={autoHide() ? "pin" : "pinOff"} size={16} tone="muted" />
        </Button>
        <Button
          testID="rail-settings-btn"
          accessibilityLabel="Settings"
          tooltip={<RailTooltip label="Settings (Ctrl+,)" />}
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
    ) : null}
  </>;
}
