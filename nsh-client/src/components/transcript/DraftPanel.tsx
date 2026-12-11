import { Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { KaxStore } from "../../store";
import type { PermissionModeName, VendorName } from "../../types";
import { Icon } from "../../ui/icons";
import { COMPOSER_CARD, EYEBROW, PAGE_TITLE } from "../../ui/tokens";
import { basenameOf } from "../../workspace";

const VENDORS: VendorName[] = ["claude", "codex", "gemini"];
const PERMISSION_MODES: PermissionModeName[] = ["ask", "auto", "plan", "bypass"];

function nextMode(cur: PermissionModeName): PermissionModeName {
  const idx = PERMISSION_MODES.indexOf(cur);
  return PERMISSION_MODES[(idx + 1) % PERMISSION_MODES.length];
}

/**
 * Centered inline New Chat card mirroring `packages/client/src/components/draft/DraftPanel.tsx`
 * & `RecentFolders.tsx`:
 * - Vertically centered in the Session Column (`max-w-[800px]`)
 * - Single rounded `COMPOSER_CARD` holding the prompt field on top and one toolbar row below
 * - Recent Folders quick-start chips underneath the card
 */
export function DraftPanel(props: { store: KaxStore }) {
  const { store } = props;

  const targetMachines = () => {
    const out: { id: string; label: string }[] = [
      { id: store.daemonInfo()?.machineId || "local", label: "Local" },
    ];
    for (const m of store.remoteMachines()) {
      if (m.online) {
        out.push({ id: m.machineId, label: m.name || m.machineId.slice(0, 10) });
      }
    }
    return out;
  };

  return (
    <View testID="draft-session-pane" class="flex-1 items-center justify-center p-6">
      <View class="w-full max-w-[760px] gap-4">
        <View class="flex-row items-center justify-between">
          <View class="gap-0.5">
            <Text class={PAGE_TITLE}>Start a new chat</Text>
            <Text class="text-muted-foreground text-xs">
              Pick a provider and folder, type your prompt, and press Enter to spawn and send in one step.
            </Text>
          </View>
          <Button
            testID="cancel-draft-btn"
            class="px-2.5 py-1 rounded-md hover:bg-row-hover"
            onPress={() => store.cancelDraft()}
          >
            <Text class="text-muted-foreground text-xs">Cancel</Text>
          </Button>
        </View>

        {/* Unified COMPOSER_CARD */}
        <View class={COMPOSER_CARD}>
          <View class="px-3.5 pt-3 pb-1.5">
            <Input
              testID="draft-prompt-input"
              class="w-full bg-transparent text-foreground text-sm"
              style={{ minHeight: 72, maxHeight: 180 }}
              multiline
              submitBehavior="submit"
              placeholder="Ask Kax to inspect, refactor, debug, or build..."
              value={store.draftText()}
              onChange={(e) => store.draftText.set(e.value)}
              onSubmit={(e) => store.spawnNewSession(e.text)}
            />
          </View>

          {/* Working Directory strip inside card */}
          <View class="px-3.5 py-1.5 border-t border-divider/70 flex-row items-center gap-2">
            <Icon name="folder" size={13} tone="muted" />
            <Input
              testID="spawn-cwd-input"
              class="flex-1 bg-transparent text-foreground text-xs font-mono"
              placeholder="Working directory (e.g. /path/to/repo)"
              value={store.spawnCwd()}
              onChange={(e) => store.spawnCwd.set(e.value)}
              onSubmit={() => store.spawnNewSession()}
            />
          </View>

          {/* Single Bottom Toolbar Row (matching composer-chrome.ts) */}
          <View class="px-3 py-2 border-t border-divider bg-background/40 flex-row items-center justify-between gap-2">
            <View class="flex-row flex-wrap items-center gap-1.5 flex-1">
              {VENDORS.map((vendor) => (
                <Button
                  testID={`draft-vendor-${vendor}`}
                  class={
                    store.spawnVendor() === vendor
                      ? "px-2.5 py-1 rounded-md bg-row-selected"
                      : "px-2.5 py-1 rounded-md hover:bg-row-hover"
                  }
                  onPress={() => store.spawnVendor.set(vendor)}
                >
                  <Text
                    class={
                      store.spawnVendor() === vendor
                        ? "text-foreground text-xs font-semibold"
                        : "text-muted-foreground text-xs"
                    }
                  >
                    {vendor[0].toUpperCase() + vendor.slice(1)}
                  </Text>
                </Button>
              ))}

              <View class="w-[1px] h-4 bg-divider mx-0.5" />

              <Button
                testID="draft-permission-btn"
                class="px-2 py-1 rounded-md hover:bg-row-hover flex-row items-center gap-1"
                onPress={() => store.draftPermissionMode.set(nextMode(store.draftPermissionMode()))}
              >
                <Icon name="shield" size={12} tone="muted" />
                <Text class="text-muted-foreground text-xs">
                  {store.draftPermissionMode()}
                </Text>
              </Button>

              {targetMachines().length > 1 ? (
                <View class="flex-row items-center gap-1">
                  {targetMachines().map((m) => (
                    <Button
                      class={
                        store.spawnMachineId() === m.id
                          ? "px-2 py-1 rounded-md bg-row-selected"
                          : "px-2 py-1 rounded-md hover:bg-row-hover"
                      }
                      onPress={() => store.spawnMachineId.set(m.id)}
                    >
                      <Text class="text-foreground text-[11px]">{m.label}</Text>
                    </Button>
                  ))}
                </View>
              ) : null}
            </View>

            <Button
              testID="spawn-submit-btn"
              class="px-3.5 py-1.5 rounded-lg bg-primary hover:bg-primary/90 flex-row items-center gap-1.5"
              onPress={() => store.spawnNewSession()}
            >
              <Icon name="send" size={13} tone="primaryFg" />
              <Text class="text-primary-foreground text-xs font-semibold">Start</Text>
            </Button>
          </View>
        </View>

        {/* Recent Folders Quick-Start Chips (`RecentFolders.tsx` parity) */}
        {store.recentFolders().length > 0 ? (
          <View class="gap-1.5">
            <Text class={EYEBROW}>Recent folders</Text>
            <View class="flex-row flex-wrap gap-1.5">
              {store.recentFolders().map((folder) => (
                <Button
                  class={
                    store.spawnCwd() === folder
                      ? "px-2.5 py-1 rounded-md bg-row-selected flex-row items-center gap-1.5"
                      : "px-2.5 py-1 rounded-md bg-card border border-border hover:bg-row-hover flex-row items-center gap-1.5"
                  }
                  onPress={() => store.spawnCwd.set(folder)}
                >
                  <Icon name="folder" size={12} tone="muted" />
                  <Text class="text-foreground text-xs">{basenameOf(folder)}</Text>
                </Button>
              ))}
            </View>
          </View>
        ) : null}
      </View>
    </View>
  );
}
