import { Scroll, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { KaxStore } from "../store";
import type { SidebarTab } from "../types";
import { Icon, KaxLogo } from "../ui/icons";
import { EYEBROW, ICON_BTN_24, navRowClass, SECTION_LABEL } from "../ui/tokens";
import { ChatList } from "./ChatList";

const SIDEBAR_TABS: { id: SidebarTab; label: string }[] = [
  { id: "sessions", label: "Chats" },
  { id: "files", label: "Files" },
  { id: "git", label: "Git" },
  { id: "fleet", label: "Fleet" },
];

function shortPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return normalized;
  return `…/${parts.slice(-2).join("/")}`;
}

/**
 * Kax Sidebar matching `SidebarHead`, `MachineSwitcher`, `WorkspaceNav`, and `ChatList`
 * from the Tauri client, using semantic design tokens (`docs/design-system.md`).
 */
export function Sidebar(props: { store: KaxStore }) {
  const { store } = props;

  const isConnected = () =>
    store.connectionState() === "connected" || store.relayState() === "connected";

  const connectionDotClass = () => {
    if (isConnected()) return "bg-ok";
    if (store.connectionState() === "connecting" || store.relayState() === "connecting") {
      return "bg-warn";
    }
    if (store.connectionState() === "error") return "bg-destructive";
    return "bg-muted-foreground/40";
  };

  return (
    <View class="flex-1 bg-sidebar border-r border-divider flex-col">
      {/* 40px SidebarHead matching SessionHeader & Reference tab strip */}
      <View class="h-10 px-2.5 border-b border-divider flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5">
          <Button
            testID="sidebar-collapse-btn"
            class={ICON_BTN_24}
            onPress={() => store.toggleSidebar()}
          >
            <Icon name="panelLeft" size={14} tone="muted" />
          </Button>
          <KaxLogo size={18} />
          <View class={`w-2 h-2 rounded-full ${connectionDotClass()}`} />
        </View>

        <View class="flex-row items-center gap-1">
          <Button
            testID="refresh-btn"
            class={ICON_BTN_24}
            onPress={() => store.refresh()}
          >
            <Icon name="refresh" size={13} tone="muted" />
          </Button>
          <Button
            testID="connect-btn"
            class={
              store.connectionState() === "connected"
                ? "px-2 py-0.5 rounded-md bg-accent hover:bg-row-selected"
                : "px-2 py-0.5 rounded-md bg-primary hover:bg-primary/90"
            }
            onPress={() => {
              if (store.connectionState() === "connected") {
                void store.disconnect();
              } else {
                void store.connect();
              }
            }}
          >
            <Text
              class={
                store.connectionState() === "connected"
                  ? "text-foreground text-[11px] font-medium"
                  : "text-primary-foreground text-[11px] font-medium"
              }
            >
              {store.connectionState() === "connected" ? "Connected" : "Connect"}
            </Text>
          </Button>
        </View>
      </View>

      {/* Machine Switcher Row + Global Search Button (matching MachineSwitcher + SearchButton) */}
      <View class="px-2 pt-2 pb-1 flex-row items-center justify-between gap-1.5">
        <Button
          testID="machine-switcher-btn"
          class="flex-1 px-2 py-1.5 rounded-md bg-background/60 hover:bg-row-hover flex-row items-center justify-between gap-1.5"
          onPress={() => store.openMachineSettings(store.activeMachineId(), "general")}
        >
          <View class="flex-row items-center gap-1.5 flex-1">
            <Icon name="monitor" size={13} tone="muted" />
            <Text class="text-foreground text-xs font-medium truncate flex-1">
              {store.machineDisplayName(store.activeMachineId(), store.activeOrigin())}
            </Text>
          </View>
          <Text class="text-muted-foreground text-[11px]">
            {store.daemonInfo()?.kaxVersion ? `v${store.daemonInfo()?.kaxVersion}` : "nsh"}
          </Text>
        </Button>

        <Button
          testID="sidebar-search-page-btn"
          class={
            store.activeWorkspacePage() === "search"
              ? "w-7 h-7 rounded-md bg-row-selected items-center justify-center"
              : "w-7 h-7 rounded-md hover:bg-row-hover items-center justify-center"
          }
          onPress={() => store.openWorkspacePage("search")}
        >
          <Icon
            name="search"
            size={14}
            tone={store.activeWorkspacePage() === "search" ? "foreground" : "muted"}
          />
        </Button>
      </View>

      {/* WorkspaceNav rows (1:1 Tauri WorkspaceNav.tsx) */}
      <View class="px-2 pb-2 border-b border-divider gap-0.5">
        <Button
          testID="new-chat-btn"
          class={
            store.draftMode() && store.activeWorkspacePage() === null
              ? navRowClass(true)
              : navRowClass(false)
          }
          disabled={!isConnected()}
          onPress={() => store.openNewChatDraft()}
        >
          <Icon name="squarePen" size={14} tone="muted" />
          <Text class="text-foreground text-xs font-medium">New chat</Text>
        </Button>

        <Button
          testID="nav-home-btn"
          class={navRowClass(store.activeWorkspacePage() === "home")}
          onPress={() => store.openWorkspacePage("home")}
        >
          <Icon name="home" size={14} tone="muted" />
          <Text class="text-foreground text-xs">Home</Text>
        </Button>

        <Button
          testID="nav-projects-btn"
          class={navRowClass(store.activeWorkspacePage() === "projects")}
          onPress={() => store.openWorkspacePage("projects")}
        >
          <Icon name="folder" size={14} tone="muted" />
          <Text class="text-foreground text-xs flex-1">Projects</Text>
          {store.projects().length > 0 ? (
            <Text class="text-muted-foreground text-[11px]">{`${store.projects().length}`}</Text>
          ) : null}
        </Button>

        <Button
          testID="nav-machine-settings-btn"
          class={navRowClass(store.machineSettingsTarget() !== null)}
          onPress={() => store.openMachineSettings(store.activeMachineId(), "general")}
        >
          <Icon name="sliders" size={14} tone="muted" />
          <Text class="text-foreground text-xs">Machine settings</Text>
        </Button>

        <Button
          testID="nav-archived-btn"
          class={navRowClass(store.activeWorkspacePage() === "archived")}
          onPress={() => store.openWorkspacePage("archived")}
        >
          <Icon name="archive" size={14} tone="muted" />
          <Text class="text-foreground text-xs flex-1">Archived</Text>
          {store.archivedSessions().length > 0 ? (
            <Text class="text-muted-foreground text-[11px]">
              {`${store.archivedSessions().length}`}
            </Text>
          ) : null}
        </Button>

        <Button
          testID="nav-plugins-page-btn"
          class={navRowClass(store.activeWorkspacePage() === "plugins")}
          onPress={() => store.openWorkspacePage("plugins")}
        >
          <Icon name="plug" size={14} tone="muted" />
          <Text class="text-foreground text-xs flex-1">Plugins</Text>
          {store.loadedPluginCount() > 0 ? (
            <Text class="text-muted-foreground text-[11px]">
              {`${store.loadedPluginCount()}`}
            </Text>
          ) : null}
        </Button>
      </View>

      {/* Primary Sidebar View Switcher: Chats | Files | Git | Fleet */}
      <View class="px-2 py-1.5 border-b border-divider flex-row gap-1">
        {SIDEBAR_TABS.map((t) => (
          <Button
            testID={`sidebar-tab-${t.id}`}
            class={
              store.sidebarTab() === t.id
                ? "flex-1 py-1 rounded-md bg-row-selected items-center"
                : "flex-1 py-1 rounded-md hover:bg-row-hover items-center"
            }
            onPress={() => {
              store.sidebarTab.set(t.id);
              if (t.id === "git") {
                store.refreshGitStatus();
              } else if (t.id === "files" && !store.currentDir() && store.activeCwd()) {
                void store.loadDirectory(store.activeCwd());
              } else if (t.id === "fleet") {
                store.reloadRelayAccounts();
              }
            }}
          >
            <Text
              class={
                store.sidebarTab() === t.id
                  ? "text-foreground text-[11px] font-semibold"
                  : "text-muted-foreground text-[11px]"
              }
            >
              {t.id === "git" && store.gitStatus().files.length > 0
                ? `Git (${store.gitStatus().files.length})`
                : t.id === "fleet" && store.remoteMachines().length > 0
                  ? `Fleet (${store.remoteMachines().length})`
                  : t.label}
            </Text>
          </Button>
        ))}
      </View>

      {/* Tab Body */}
      {store.sidebarTab() === "sessions" ? (
        <View class="flex-1 flex-col">
          <View class="px-2.5 py-2 border-b border-divider gap-1.5">
            <Input
              testID="session-search-input"
              class="px-2.5 py-1 rounded-md border border-input/50 bg-background text-foreground text-xs"
              placeholder="Filter chats..."
              value={store.sessionSearch()}
              onChange={(e) => store.sessionSearch.set(e.value)}
            />

            {store.machineFilter() !== "all" ? (
              <View class="flex-row items-center justify-between px-2 py-1 rounded-md bg-accent">
                <Text class="text-foreground text-[11px]">
                  {`Machine: ${store.machineDisplayName(store.machineFilter())}`}
                </Text>
                <Button class="px-1" onPress={() => store.machineFilter.set("all")}>
                  <Text class="text-primary-ink text-[11px] font-medium">All</Text>
                </Button>
              </View>
            ) : null}
          </View>

          <Scroll class="flex-1" contentClass="p-2 gap-3">
            <ChatList store={store} />
          </Scroll>
        </View>
      ) : store.sidebarTab() === "files" ? (
        <View class="flex-1 flex-col">
          <View class="px-2.5 py-2 border-b border-divider flex-row items-center justify-between gap-1">
            <Text class="text-muted-foreground text-[11px] font-mono truncate flex-1">
              {store.currentDir() ? shortPath(store.currentDir()) : "No directory loaded"}
            </Text>
            {store.parentDir() ? (
              <Button
                testID="dir-up-btn"
                class="px-1.5 py-0.5 rounded-md bg-accent hover:bg-row-selected"
                onPress={() => {
                  const parent = store.parentDir();
                  if (parent) {
                    void store.loadDirectory(
                      parent,
                      store.currentDirOrigin(),
                      store.currentDirMachineId(),
                    );
                  }
                }}
              >
                <Text class="text-foreground text-[11px]">Up</Text>
              </Button>
            ) : null}
          </View>

          <Scroll class="flex-1" contentClass="p-1.5 gap-0.5">
            {store.dirLoading() ? (
              <Text class="px-2 py-2 text-muted-foreground text-xs">Loading...</Text>
            ) : store.dirError() ? (
              <Text class="px-2 py-2 text-destructive text-xs">{store.dirError()}</Text>
            ) : store.dirEntries().length === 0 ? (
              <Text class="px-2 py-2 text-muted-foreground text-xs">
                Select a chat or project to browse files
              </Text>
            ) : (
              store.dirEntries().map((entry) => (
                <Button
                  testID={`fs-entry-${entry.name}`}
                  class="px-2 py-1 rounded-md hover:bg-row-hover flex-row items-center gap-1.5"
                  onPress={() => {
                    if (entry.isDir) {
                      void store.loadDirectory(
                        entry.path,
                        store.currentDirOrigin(),
                        store.currentDirMachineId(),
                      );
                    } else {
                      void store.openFileInReference(
                        entry.path,
                        undefined,
                        store.currentDirOrigin(),
                        store.currentDirMachineId(),
                      );
                    }
                  }}
                >
                  <Icon
                    name={entry.isDir ? "folder" : "fileCode"}
                    size={13}
                    tone={entry.isDir ? "foreground" : "muted"}
                  />
                  <Text
                    class={
                      entry.isDir
                        ? "text-foreground text-xs font-medium flex-1 truncate"
                        : "text-foreground/90 text-xs flex-1 truncate"
                    }
                  >
                    {entry.name}
                  </Text>
                </Button>
              ))
            )}
          </Scroll>
        </View>
      ) : store.sidebarTab() === "git" ? (
        <View class="flex-1 flex-col">
          <View class="px-2.5 py-2 border-b border-divider flex-row items-center justify-between gap-1">
            <View class="flex-row items-center gap-1.5 flex-1">
              <Icon name="gitBranch" size={13} tone="muted" />
              <Text class="text-foreground text-xs font-medium truncate flex-1">
                {store.gitStatus().isRepo
                  ? store.gitStatus().branch || "HEAD"
                  : "Not a Git repo"}
              </Text>
            </View>
            <Button
              testID="git-refresh-btn"
              class={ICON_BTN_24}
              onPress={() => store.refreshGitStatus()}
            >
              <Icon name="refresh" size={12} tone="muted" />
            </Button>
          </View>

          <Scroll class="flex-1" contentClass="p-2 gap-1.5">
            {store.gitStatus().isRepo ? (
              <Button
                testID="git-all-diff-btn"
                class="px-2.5 py-1.5 rounded-md bg-accent hover:bg-row-selected items-center"
                onPress={() => store.openDiffInReference(null)}
              >
                <Text class="text-foreground text-xs font-medium">Open Full Repo Diff</Text>
              </Button>
            ) : null}

            {store.gitStatus().error ? (
              <Text class="px-2 py-2 text-destructive text-xs">{store.gitStatus().error}</Text>
            ) : store.gitStatus().files.length === 0 ? (
              <Text class="px-2 py-3 text-muted-foreground text-xs">
                {store.gitStatus().isRepo
                  ? "Working tree is clean"
                  : "Select a Git project to view changes"}
              </Text>
            ) : (
              store.gitStatus().files.map((file) => (
                <Button
                  testID={`git-file-${file.path}`}
                  class="px-2 py-1.5 rounded-md hover:bg-row-hover flex-row items-center justify-between gap-2"
                  onPress={() => store.openDiffInReference(file.path)}
                >
                  <Text class="text-foreground text-xs truncate flex-1">{file.path}</Text>
                  <View class="px-1.5 py-0.5 rounded bg-warn/15">
                    <Text class="text-warn text-[11px] font-mono font-semibold">
                      {file.code}
                    </Text>
                  </View>
                </Button>
              ))
            )}
          </Scroll>
        </View>
      ) : (
        /* Multi-Machine E2E Relay Fleet Tab */
        <Scroll class="flex-1" contentClass="p-2.5 gap-3">
          <View class="p-2.5 rounded-md bg-background border border-border gap-1.5">
            <View class="flex-row items-center justify-between">
              <Text class="text-foreground text-xs font-semibold">This Machine (Local)</Text>
              <View
                class={
                  store.connectionState() === "connected"
                    ? "px-1.5 py-0.5 rounded bg-ok/15"
                    : "px-1.5 py-0.5 rounded bg-muted"
                }
              >
                <Text
                  class={
                    store.connectionState() === "connected"
                      ? "text-ok text-[11px] font-medium"
                      : "text-muted-foreground text-[11px]"
                  }
                >
                  {store.connectionState()}
                </Text>
              </View>
            </View>
            <Button
              class="py-1 rounded-md bg-accent hover:bg-row-selected items-center"
              onPress={() => {
                store.machineFilter.set("local");
                store.sidebarTab.set("sessions");
              }}
            >
              <Text class="text-foreground text-[11px]">Filter Local Chats</Text>
            </Button>
          </View>

          <View class="gap-1.5">
            <View class="flex-row items-center justify-between">
              <Text class={SECTION_LABEL}>E2E RELAY ACCOUNTS</Text>
              {store.relayState() === "connected" ? (
                <Button
                  testID="relay-disconnect-btn"
                  class="px-2 py-0.5 rounded bg-destructive/15"
                  onPress={() => void store.disconnectRelay()}
                >
                  <Text class="text-destructive text-[11px]">Disconnect</Text>
                </Button>
              ) : null}
            </View>

            {store.relayError() ? (
              <Text class="text-destructive text-xs">{store.relayError()}</Text>
            ) : null}

            {store.relayAccounts().length === 0 ? (
              <View class="p-2.5 rounded-md bg-accent/50 gap-1">
                <Text class="text-foreground text-xs font-medium">No saved relay accounts</Text>
                <Text class="text-muted-foreground text-[11px]">
                  Run `kax login &lt;relay-url&gt;` to enroll an account in ~/.kax/accounts.
                </Text>
              </View>
            ) : (
              store.relayAccounts().map((acc) => (
                <View class="p-2.5 rounded-md bg-background border border-border gap-1.5">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-foreground text-xs font-medium truncate flex-1">
                      {acc.displayName || acc.accountId}
                    </Text>
                    <View class="px-1.5 py-0.5 rounded bg-accent">
                      <Text class="text-primary-ink text-[11px] font-medium">
                        {acc.signedOut ? "Signed out" : "E2E"}
                      </Text>
                    </View>
                  </View>
                  <Text class="text-muted-foreground text-[11px] truncate">{acc.relayUrl}</Text>
                  <Button
                    testID={`relay-connect-${acc.accountId}`}
                    class="py-1 rounded-md bg-primary hover:bg-primary/90 items-center disabled:opacity-40"
                    disabled={acc.signedOut || store.relayState() === "connecting"}
                    onPress={() => void store.connectRelay(acc.accountId)}
                  >
                    <Text class="text-primary-foreground text-[11px] font-medium">
                      {store.relayState() === "connecting" ? "Connecting..." : "Connect Relay"}
                    </Text>
                  </Button>
                </View>
              ))
            )}
          </View>

          {store.relayState() === "connected" ? (
            <View class="gap-1.5">
              <View class="flex-row items-center justify-between">
                <Text class={EYEBROW}>
                  {`REMOTE MACHINES (${store.remoteMachines().length})`}
                </Text>
                <Button
                  testID="relay-refresh-machines-btn"
                  class="px-2 py-0.5 rounded-md bg-accent"
                  onPress={() => void store.refreshRelayMachines()}
                >
                  <Text class="text-foreground text-[11px]">Refresh</Text>
                </Button>
              </View>

              {store.remoteMachines().length === 0 ? (
                <Text class="text-muted-foreground text-xs">No machines registered on relay</Text>
              ) : (
                store.remoteMachines().map((m) => {
                  const fail = () => store.dialFailures()[m.machineId];
                  return (
                    <Button
                      testID={`remote-machine-${m.machineId}`}
                      class="p-2.5 rounded-md bg-background border border-border hover:bg-row-hover gap-1"
                      onPress={() => {
                        store.machineFilter.set(m.machineId);
                        store.sidebarTab.set("sessions");
                      }}
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-1.5 flex-1">
                          <View
                            class={
                              m.online
                                ? "w-2 h-2 rounded-full bg-ok"
                                : "w-2 h-2 rounded-full bg-muted-foreground/40"
                            }
                          />
                          <Text class="text-foreground text-xs font-medium truncate flex-1">
                            {m.name || m.machineId}
                          </Text>
                        </View>
                        <Text class="text-muted-foreground text-[11px]">
                          {m.online ? "Online" : "Offline"}
                        </Text>
                      </View>
                      {m.capabilities.length > 0 ? (
                        <Text class="text-muted-foreground text-[11px]">
                          {m.capabilities.join(" · ")}
                        </Text>
                      ) : null}
                      {fail() ? (
                        <Text class="text-warn text-[11px] truncate">
                          {`Dial retry #${fail()!.attempts}: ${fail()!.reason}`}
                        </Text>
                      ) : null}
                    </Button>
                  );
                })
              )}
            </View>
          ) : null}
        </Scroll>
      )}

      {/* Compact Utility Footer: Palette, Plugins, Settings */}
      <View class="px-2 py-1.5 border-t border-divider flex-row items-center gap-1">
        <Button
          testID="open-command-palette-btn"
          class="flex-1 px-2 py-1 rounded-md hover:bg-row-hover flex-row items-center justify-center gap-1"
          onPress={() => store.commandPaletteOpen.set(true)}
        >
          <Icon name="command" size={12} tone="muted" />
          <Text class="text-muted-foreground text-[11px]">Palette</Text>
        </Button>
        <Button
          testID="open-plugins-btn"
          class="px-2 py-1 rounded-md hover:bg-row-hover items-center"
          onPress={() => {
            store.refreshPlugins();
            store.pluginsOpen.set(true);
          }}
        >
          <Text class="text-muted-foreground text-[11px]">
            {store.loadedPluginCount() > 0
              ? `Plugins (${store.loadedPluginCount()})`
              : "Plugins"}
          </Text>
        </Button>
        <Button
          testID="open-settings-btn"
          class="px-2 py-1 rounded-md hover:bg-row-hover items-center"
          onPress={() => store.openSettings("appearance")}
        >
          <Text class="text-muted-foreground text-[11px]">Settings</Text>
        </Button>
      </View>
    </View>
  );
}
