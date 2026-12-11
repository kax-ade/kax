import { Scroll, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { KaxStore } from "../store";
import type { SessionSummary, SidebarTab } from "../types";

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

function sessionLabel(session: SessionSummary): string {
  return session.title || session.name || session.sessionId.slice(0, 12);
}

function statusDotClass(session: SessionSummary): string {
  const st = (session.state || session.status || "").toLowerCase();
  if (st.includes("wait") || st.includes("approval")) return "bg-amber-500";
  if (st.includes("run") || st.includes("busy") || st.includes("active") || st.includes("stream")) {
    return "bg-emerald-500";
  }
  if (st.includes("err") || st.includes("fail")) return "bg-red-500";
  return "bg-muted-foreground/50";
}

export function Sidebar(props: { store: KaxStore }) {
  const { store } = props;

  return (
    <View class="flex-1 bg-card border-r border-border flex-col">
      {/* Brand + Connection Header */}
      <View class="px-3 py-3 border-b border-border gap-2">
        <View class="flex-row items-center justify-between">
          <View class="flex-row items-center gap-2">
            <View
              class={
                store.connectionState() === "connected" || store.relayState() === "connected"
                  ? "w-2.5 h-2.5 rounded-full bg-emerald-500"
                  : store.connectionState() === "connecting" || store.relayState() === "connecting"
                    ? "w-2.5 h-2.5 rounded-full bg-amber-500"
                    : store.connectionState() === "error"
                      ? "w-2.5 h-2.5 rounded-full bg-red-500"
                      : "w-2.5 h-2.5 rounded-full bg-muted-foreground/40"
              }
            />
            <Text class="text-foreground font-semibold text-sm">Kax</Text>
            <View class="px-1.5 py-0.5 rounded bg-muted">
              <Text class="text-muted-foreground text-[10px]">
                {store.daemonInfo()?.kaxVersion ? `v${store.daemonInfo()?.kaxVersion}` : "nsh"}
              </Text>
            </View>
          </View>

          <View class="flex-row items-center gap-1">
            <Button
              testID="refresh-btn"
              class="px-2 py-1 rounded bg-muted hover:bg-muted/80"
              onPress={() => store.refresh()}
            >
              <Text class="text-foreground text-xs">Refresh</Text>
            </Button>
            <Button
              testID="connect-btn"
              class="px-2 py-1 rounded bg-primary hover:bg-primary/90"
              onPress={() => {
                if (store.connectionState() === "connected") {
                  void store.disconnect();
                } else {
                  void store.connect();
                }
              }}
            >
              <Text class="text-primary-foreground text-xs">
                {store.connectionState() === "connected" ? "Disconnect" : "Connect"}
              </Text>
            </Button>
          </View>
        </View>

        <Text class="text-muted-foreground text-xs truncate">
          {store.connectionState() === "connected"
            ? store.relayState() === "connected"
              ? `Local + Relay (${store.remoteMachines().filter((m) => m.online).length} online)`
              : store.daemonUrl() || "Connected to local kaxd"
            : store.relayState() === "connected"
              ? `Relay: ${store.relayAccountLabel() || store.relayUrl()}`
              : store.connectionState() === "connecting"
                ? "Connecting to local kaxd..."
                : store.connectionError() ||
                  (store.lockSummary()?.found
                    ? `Local ready on port ${store.lockSummary()?.port}`
                    : "No local daemon.lock found")}
        </Text>
      </View>

      {/* Primary Sidebar Navigation: Chats | Files | Git | Fleet */}
      <View class="px-2 py-2 border-b border-border flex-row gap-1">
        {SIDEBAR_TABS.map((t) => (
          <Button
            testID={`sidebar-tab-${t.id}`}
            class={
              store.sidebarTab() === t.id
                ? "flex-1 py-1.5 rounded bg-accent items-center"
                : "flex-1 py-1.5 rounded hover:bg-accent/60 items-center"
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
          <View class="px-3 py-2 border-b border-border gap-2">
            <Button
              testID="new-chat-btn"
              class="px-3 py-1.5 rounded bg-primary hover:bg-primary/90 items-center disabled:opacity-40"
              disabled={store.connectionState() !== "connected" && store.relayState() !== "connected"}
              onPress={() => store.openNewChatDraft()}
            >
              <Text class="text-primary-foreground text-xs font-medium">+ New Chat</Text>
            </Button>

            <Input
              testID="session-search-input"
              class="px-2.5 py-1.5 rounded border border-border bg-background text-foreground text-xs"
              placeholder="Filter chats by title, vendor, or path..."
              value={store.sessionSearch()}
              onChange={(e) => store.sessionSearch.set(e.value)}
            />

            {store.machineFilter() !== "all" ? (
              <View class="flex-row items-center justify-between px-2 py-1 rounded bg-primary/10">
                <Text class="text-primary text-[11px]">
                  {`Machine: ${store.machineDisplayName(store.machineFilter())}`}
                </Text>
                <Button class="px-1" onPress={() => store.machineFilter.set("all")}>
                  <Text class="text-primary text-[11px]">Show All</Text>
                </Button>
              </View>
            ) : null}
          </View>

          <Scroll class="flex-1" contentClass="p-2 gap-3">
            <View class="gap-1">
              <Text class="px-1 text-muted-foreground text-xs font-semibold">
                {`SESSIONS (${store.filteredSessions().length})`}
              </Text>

              {store.filteredSessions().length === 0 ? (
                <View class="px-2 py-4 rounded bg-muted/40 items-center">
                  <Text class="text-muted-foreground text-xs">
                    {store.sessionSearch().trim()
                      ? "No sessions match your filter"
                      : store.connectionState() === "connected" || store.relayState() === "connected"
                        ? "No active sessions yet"
                        : "Connect local daemon or relay"}
                  </Text>
                </View>
              ) : (
                store.filteredSessions().map((session) => {
                  const selected = () =>
                    !store.draftMode() && store.selectedSessionId() === session.sessionId;
                  const pendingCount = () =>
                    store.transcripts()[session.sessionId]?.approvals.length ?? 0;

                  return (
                    <Button
                      testID={`session-row-${session.sessionId}`}
                      class={
                        selected()
                          ? "px-2.5 py-2 rounded-lg bg-accent gap-1"
                          : "px-2.5 py-2 rounded-lg hover:bg-accent/60 gap-1"
                      }
                      onPress={() => store.selectSession(session.sessionId)}
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-1.5 flex-1">
                          <View class={`w-2 h-2 rounded-full ${statusDotClass(session)}`} />
                          <Text class="text-foreground text-xs font-medium flex-1 truncate">
                            {sessionLabel(session)}
                          </Text>
                        </View>
                        <View class="px-1.5 py-0.5 rounded bg-muted">
                          <Text class="text-muted-foreground text-[10px]">{session.vendor}</Text>
                        </View>
                      </View>

                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-muted-foreground text-[11px] flex-1 truncate">
                          {session.origin === "relay"
                            ? `${store.machineDisplayName(session.machineId, "relay")} · ${shortPath(session.cwd)}`
                            : shortPath(session.cwd)}
                        </Text>
                        {pendingCount() > 0 ? (
                          <View class="px-1.5 py-0.5 rounded bg-amber-500/20">
                            <Text class="text-amber-500 text-[10px] font-semibold">
                              {`${pendingCount()} approval`}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    </Button>
                  );
                })
              )}
            </View>

            {store.projects().length > 0 ? (
              <View class="gap-1 pt-2 border-t border-border">
                <Text class="px-1 text-muted-foreground text-xs font-semibold">
                  {`PROJECTS (${store.projects().length})`}
                </Text>
                {store.projects().map((project) => {
                  const root = project.path || project.repoRoot || "";
                  return (
                    <Button
                      class="px-2.5 py-1.5 rounded hover:bg-muted/60 gap-0.5"
                      onPress={() => {
                        if (root) {
                          void store.loadDirectory(root);
                          store.refreshGitStatus(root);
                          store.sidebarTab.set("files");
                        }
                      }}
                    >
                      <Text class="text-foreground text-xs font-medium truncate">
                        {project.name}
                      </Text>
                      {root ? (
                        <Text class="text-muted-foreground text-[11px] truncate">
                          {shortPath(root)}
                        </Text>
                      ) : null}
                    </Button>
                  );
                })}
              </View>
            ) : null}
          </Scroll>
        </View>
      ) : store.sidebarTab() === "files" ? (
        <View class="flex-1 flex-col">
          <View class="px-2.5 py-2 border-b border-border flex-row items-center justify-between gap-1">
            <Text class="text-muted-foreground text-[11px] truncate flex-1">
              {store.currentDir() ? shortPath(store.currentDir()) : "No directory loaded"}
            </Text>
            {store.parentDir() ? (
              <Button
                testID="dir-up-btn"
                class="px-1.5 py-0.5 rounded bg-muted hover:bg-muted/80"
                onPress={() => {
                  const parent = store.parentDir();
                  if (parent) void store.loadDirectory(parent);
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
              <Text class="px-2 py-2 text-red-500 text-xs">{store.dirError()}</Text>
            ) : store.dirEntries().length === 0 ? (
              <Text class="px-2 py-2 text-muted-foreground text-xs">
                Select a chat or project to browse files
              </Text>
            ) : (
              store.dirEntries().map((entry) => (
                <Button
                  testID={`fs-entry-${entry.name}`}
                  class="px-2 py-1.5 rounded hover:bg-muted/70 flex-row items-center gap-1.5"
                  onPress={() => {
                    if (entry.isDir) {
                      void store.loadDirectory(entry.path);
                    } else {
                      void store.openFileInReference(entry.path);
                    }
                  }}
                >
                  <Text class="text-muted-foreground text-[11px] font-mono">
                    {entry.isDir ? "▸" : "·"}
                  </Text>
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
          <View class="px-2.5 py-2 border-b border-border flex-row items-center justify-between gap-1">
            <Text class="text-foreground text-xs font-medium truncate flex-1">
              {store.gitStatus().isRepo
                ? `Branch: ${store.gitStatus().branch || "HEAD"}`
                : "Not a Git repo"}
            </Text>
            <Button
              testID="git-refresh-btn"
              class="px-2 py-0.5 rounded bg-muted hover:bg-muted/80"
              onPress={() => store.refreshGitStatus()}
            >
              <Text class="text-foreground text-[11px]">Refresh</Text>
            </Button>
          </View>

          <Scroll class="flex-1" contentClass="p-2 gap-1.5">
            {store.gitStatus().isRepo ? (
              <Button
                testID="git-all-diff-btn"
                class="px-2.5 py-1.5 rounded bg-primary/15 border border-primary/30 items-center"
                onPress={() => store.openDiffInReference(null)}
              >
                <Text class="text-primary text-xs font-medium">Open Full Repo Diff</Text>
              </Button>
            ) : null}

            {store.gitStatus().error ? (
              <Text class="px-2 py-2 text-red-500 text-xs">{store.gitStatus().error}</Text>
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
                  class="px-2 py-1.5 rounded hover:bg-muted/70 flex-row items-center justify-between gap-2"
                  onPress={() => store.openDiffInReference(file.path)}
                >
                  <Text class="text-foreground text-xs truncate flex-1">{file.path}</Text>
                  <View class="px-1.5 py-0.5 rounded bg-muted">
                    <Text class="text-amber-500 text-[10px] font-mono font-semibold">
                      {file.code}
                    </Text>
                  </View>
                </Button>
              ))
            )}
          </Scroll>
        </View>
      ) : (
        /* Phase 4: Multi-Machine Relay Fleet Tab */
        <Scroll class="flex-1" contentClass="p-2.5 gap-3">
          {/* Local Machine Card */}
          <View class="p-2.5 rounded-lg bg-background border border-border gap-1.5">
            <View class="flex-row items-center justify-between">
              <Text class="text-foreground text-xs font-semibold">This Machine (Local)</Text>
              <View
                class={
                  store.connectionState() === "connected"
                    ? "px-1.5 py-0.5 rounded bg-emerald-500/15"
                    : "px-1.5 py-0.5 rounded bg-muted"
                }
              >
                <Text
                  class={
                    store.connectionState() === "connected"
                      ? "text-emerald-500 text-[10px]"
                      : "text-muted-foreground text-[10px]"
                  }
                >
                  {store.connectionState()}
                </Text>
              </View>
            </View>
            <Button
              class="py-1 rounded bg-muted hover:bg-muted/80 items-center"
              onPress={() => {
                store.machineFilter.set("local");
                store.sidebarTab.set("sessions");
              }}
            >
              <Text class="text-foreground text-[11px]">Filter Local Chats</Text>
            </Button>
          </View>

          {/* Relay Accounts & Connection */}
          <View class="gap-1.5">
            <View class="flex-row items-center justify-between">
              <Text class="text-muted-foreground text-xs font-semibold">E2E RELAY ACCOUNTS</Text>
              {store.relayState() === "connected" ? (
                <Button
                  testID="relay-disconnect-btn"
                  class="px-2 py-0.5 rounded bg-red-500/15"
                  onPress={() => void store.disconnectRelay()}
                >
                  <Text class="text-red-500 text-[10px]">Disconnect</Text>
                </Button>
              ) : null}
            </View>

            {store.relayError() ? (
              <Text class="text-red-500 text-xs">{store.relayError()}</Text>
            ) : null}

            {store.relayAccounts().length === 0 ? (
              <View class="p-2.5 rounded bg-muted/40 gap-1">
                <Text class="text-foreground text-xs font-medium">No saved relay accounts</Text>
                <Text class="text-muted-foreground text-[11px]">
                  Run `kax login &lt;relay-url&gt;` to enroll an account in ~/.kax/accounts.
                </Text>
              </View>
            ) : (
              store.relayAccounts().map((acc) => (
                <View class="p-2.5 rounded bg-background border border-border gap-1.5">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-foreground text-xs font-medium truncate flex-1">
                      {acc.displayName || acc.accountId}
                    </Text>
                    <View class="px-1.5 py-0.5 rounded bg-primary/15">
                      <Text class="text-primary text-[10px]">
                        {acc.signedOut ? "Signed out" : "E2E"}
                      </Text>
                    </View>
                  </View>
                  <Text class="text-muted-foreground text-[11px] truncate">{acc.relayUrl}</Text>
                  <Button
                    testID={`relay-connect-${acc.accountId}`}
                    class="py-1 rounded bg-primary hover:bg-primary/90 items-center disabled:opacity-40"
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

          {/* Remote Machines Roster */}
          {store.relayState() === "connected" ? (
            <View class="gap-1.5">
              <View class="flex-row items-center justify-between">
                <Text class="text-muted-foreground text-xs font-semibold">
                  {`REMOTE MACHINES (${store.remoteMachines().length})`}
                </Text>
                <Button
                  testID="relay-refresh-machines-btn"
                  class="px-2 py-0.5 rounded bg-muted"
                  onPress={() => void store.refreshRelayMachines()}
                >
                  <Text class="text-foreground text-[10px]">Refresh</Text>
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
                      class="p-2.5 rounded bg-background border border-border hover:bg-muted/60 gap-1"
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
                                ? "w-2 h-2 rounded-full bg-emerald-500"
                                : "w-2 h-2 rounded-full bg-muted-foreground/40"
                            }
                          />
                          <Text class="text-foreground text-xs font-medium truncate flex-1">
                            {m.name || m.machineId}
                          </Text>
                        </View>
                        <Text class="text-muted-foreground text-[10px]">
                          {m.online ? "Online" : "Offline"}
                        </Text>
                      </View>
                      {m.capabilities.length > 0 ? (
                        <Text class="text-muted-foreground text-[10px]">
                          {m.capabilities.join(" · ")}
                        </Text>
                      ) : null}
                      {fail() ? (
                        <Text class="text-amber-500 text-[10px] truncate">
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

      {/* Phase 5 & 6 Footer Utility Bar: Command Palette, Plugins, Settings */}
      <View class="px-2 py-2 border-t border-border bg-card/80 flex-row items-center gap-1">
        <Button
          testID="open-command-palette-btn"
          class="flex-1 px-2 py-1.5 rounded bg-muted/60 hover:bg-muted items-center"
          onPress={() => store.commandPaletteOpen.set(true)}
        >
          <Text class="text-foreground text-[11px]">Palette (⌘K)</Text>
        </Button>
        <Button
          testID="open-plugins-btn"
          class="px-2 py-1.5 rounded bg-muted/60 hover:bg-muted items-center"
          onPress={() => {
            store.refreshPlugins();
            store.pluginsOpen.set(true);
          }}
        >
          <Text class="text-foreground text-[11px]">
            {store.loadedPluginCount() > 0
              ? `Plugins (${store.loadedPluginCount()})`
              : "Plugins"}
          </Text>
        </Button>
        <Button
          testID="open-settings-btn"
          class="px-2 py-1.5 rounded bg-muted/60 hover:bg-muted items-center"
          onPress={() => store.settingsOpen.set(true)}
        >
          <Text class="text-foreground text-[11px]">Settings</Text>
        </Button>
      </View>
    </View>
  );
}
