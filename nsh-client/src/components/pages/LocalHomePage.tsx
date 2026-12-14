import { Scroll, Text, View } from "nsh";
import { Button, Switch } from "nsh/base";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { IdleWorktrees } from "./IdleWorktrees";
import { QuickSetupButton } from "../QuickSetup";
import { EYEBROW, PAGE_TITLE, SECTION_LABEL } from "../../ui/tokens";

/**
 * Mirrors `packages/client/src/components/workspacePages/LocalHomePage.tsx` and
 * `home/EnvironmentCheckPanel.tsx`: centered `max-w-xl` work hub with New chat CTA,
 * environment health diagnostics, project auto-register toggle, and quick links.
 */
export function LocalHomePage(props: { store: KaxStore }) {
  const { store } = props;

  const isLocalConnected = () => store.connectionState() === "connected";
  const vendorsDetected = () => {
    const set = new Set<string>();
    for (const m of store.activeVendorModels()) {
      if (m.vendor) set.add(m.vendor);
    }
    return [...set];
  };

  return (
    <Scroll class="flex-1 bg-background" contentClass="p-6 items-center">
      <View class="w-full max-w-xl gap-5">
        <View class="gap-2">
          <Text class={PAGE_TITLE}>
            {isLocalConnected() ? "Ready to work" : "Connect to Kax engine"}
          </Text>
          <Text class="text-muted-foreground text-xs">
            {isLocalConnected()
              ? `Local kaxd v${store.daemonInfo()?.kaxVersion || "0.2.25"} · ${store.projects().length} projects · ${store.filteredSessions().length} active chats`
              : store.connectionError() ||
                "Start your local `kax up` daemon or connect an E2E relay account to begin."}
          </Text>
          <View class="flex-row flex-wrap items-center gap-2 pt-1">
            <Button
              testID="home-new-chat-btn"
              class="px-3.5 py-2 rounded-md bg-primary hover:bg-primary/90 flex-row items-center gap-1.5 disabled:opacity-40"
              disabled={!isLocalConnected() && store.relayState() !== "connected"}
              onPress={() => store.openNewChatDraft()}
            >
              <Icon name="squarePen" size={14} tone="primaryFg" />
              <Text class="text-primary-foreground text-xs font-medium">New chat</Text>
            </Button>
            {!isLocalConnected() ? (
              <Button
                testID="home-reconnect-btn"
                class="px-3 py-2 rounded-md bg-accent hover:bg-row-selected"
                onPress={() => void store.connect()}
              >
                <Text class="text-foreground text-xs font-medium">Reconnect Local</Text>
              </Button>
            ) : null}
          </View>
        </View>

        {/* Environment Check Panel */}
        <View class="p-4 rounded-lg bg-card border border-border gap-3">
          <View class="flex-row items-center justify-between gap-2">
            <Text class={SECTION_LABEL}>Environment Check</Text>
            <Button
              testID="home-check-again-btn"
              class="px-2.5 py-1 rounded-md bg-accent hover:bg-row-selected flex-row items-center gap-1"
              onPress={() => store.refresh()}
            >
              <Icon name="refresh" size={12} tone="foreground" />
              <Text class="text-foreground text-xs">Check again</Text>
            </Button>
          </View>

          <View class="gap-2">
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-2">
                <Icon
                  name={isLocalConnected() ? "circleCheck" : "circleX"}
                  size={14}
                  tone={isLocalConnected() ? "ok" : "destructive"}
                />
                <Text class="text-foreground text-xs font-medium">Local daemon (kaxd)</Text>
              </View>
              <Text class="text-muted-foreground text-xs font-mono">
                {isLocalConnected()
                  ? store.daemonUrl() || "connected"
                  : store.lockSummary()?.found
                    ? `port ${store.lockSummary()?.port}`
                    : "not running"}
              </Text>
            </View>

            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-2">
                <Icon
                  name={store.loadedPluginCount() > 0 ? "circleCheck" : "circle"}
                  size={14}
                  tone={store.loadedPluginCount() > 0 ? "ok" : "muted"}
                />
                <Text class="text-foreground text-xs font-medium">Loaded plugins & providers</Text>
              </View>
              <Text class="text-muted-foreground text-xs">
                {`${store.loadedPluginCount()} plugins · ${vendorsDetected().join(", ") || "claude, codex, gemini"}`}
              </Text>
            </View>

            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-2">
                <Icon
                  name={store.relayState() === "connected" ? "circleCheck" : "globe"}
                  size={14}
                  tone={store.relayState() === "connected" ? "ok" : "muted"}
                />
                <Text class="text-foreground text-xs font-medium">Multi-machine E2E relay</Text>
              </View>
              <Text class="text-muted-foreground text-xs">
                {store.relayState() === "connected"
                  ? `${store.remoteMachines().filter((m) => m.online).length} online`
                  : `${store.relayAccounts().length} saved accounts`}
              </Text>
            </View>
            <IdleWorktrees inventory={store.worktrees}/>
          </View>
        </View>

        {/* Projects Section */}
        <View class="pt-4 border-t border-divider gap-3">
          <Text class={SECTION_LABEL}>Projects</Text>
          <View class="p-3.5 rounded-lg bg-card border border-border flex-row items-center justify-between gap-4">
            <View class="flex-1 gap-0.5">
              <Text class="text-foreground text-sm font-medium">Auto-register folders</Text>
              <Text class="text-muted-foreground text-xs">
                Automatically register working directories discovered from local chats
              </Text>
            </View>
            <Switch
              testID="home-auto-register-switch"
              checked={store.settings().autoRegisterFolders}
              accessibilityLabel="Auto-register folders"
              trackClass="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
              thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
              onChange={(e) => store.updateSettings({ autoRegisterFolders: e.checked })}
            />
          </View>
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-sm text-foreground flex-1">Show sessions started by scripts and agents</Text>
            <Switch
              testID="show-automated-sessions"
              checked={store.settings().showAutomatedSessions}
              accessibilityLabel="Show sessions started by scripts and agents"
              trackClass="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
              thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
              onChange={(e) => store.updateSettings({ showAutomatedSessions: e.checked })}
            />
          </View>

          <View class="flex-row flex-wrap gap-2">
            <QuickSetupButton store={store} source="home"/>
            <Button
              testID="home-open-projects-btn"
              class="px-3 py-1.5 rounded-md bg-card border border-border hover:bg-row-hover flex-row items-center gap-1.5"
              onPress={() => store.openWorkspacePage("projects")}
            >
              <Icon name="folder" size={13} tone="muted" />
              <Text class="text-foreground text-xs font-medium">Browse Projects</Text>
            </Button>
            <Button class="px-3 py-1.5 rounded-md bg-card border border-border hover:bg-row-hover" onPress={() => store.openWorkspacePage("newProject")}>
              <Text class="text-foreground text-xs font-medium">Create project</Text>
            </Button>
            <Button class="px-3 py-1.5 rounded-md bg-card border border-border hover:bg-row-hover" onPress={() => store.openWorkspacePage("importProjects")}>
              <Text class="text-foreground text-xs font-medium">Import projects</Text>
            </Button>
            <Button
              testID="home-open-plugins-btn"
              class="px-3 py-1.5 rounded-md bg-card border border-border hover:bg-row-hover flex-row items-center gap-1.5"
              onPress={() => store.openWorkspacePage("plugins")}
            >
              <Icon name="plug" size={13} tone="muted" />
              <Text class="text-foreground text-xs font-medium">Plugin Store</Text>
            </Button>
            <Button
              testID="home-open-machine-settings-btn"
              class="px-3 py-1.5 rounded-md bg-card border border-border hover:bg-row-hover flex-row items-center gap-1.5"
              onPress={() => store.openMachineSettings(store.daemonInfo()?.machineId || "local", "general","local")}
            >
              <Icon name="sliders" size={13} tone="muted" />
              <Text class="text-foreground text-xs font-medium">Machine Settings</Text>
            </Button>
          </View>
        </View>

        <View class="pt-2">
          <Text class={EYEBROW}>
            {`State dir: ${store.lockSummary()?.stateDir || "~/.kax"}`}
          </Text>
        </View>
      </View>
    </Scroll>
  );
}
