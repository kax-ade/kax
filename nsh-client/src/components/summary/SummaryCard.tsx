import { computed, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { EYEBROW, ICON_BTN_24 } from "../../ui/tokens";
import { basenameOf } from "../../workspace";
import { LoopSection } from "./LoopSection";

/**
 * 288px (`w-[288px]` / `18rem`) quiet Session Summary Card mirroring
 * `packages/client/src/components/summary/SummaryCard.tsx` and `docs/design-system.md`:
 * - Pinned beside the 800px transcript when session column width >= 1144px,
 *   or shown as an inline collapsible side card when toggled on narrower panes.
 * - Always renders its 3 core sections (`Goals`, `Subagents`, `Outputs`) with
 *   quiet muted empty states, plus `Git` uncommitted changes when dirty.
 */
export function SummaryCard(props: { store: KaxStore; overlay?: boolean }) {
  const { store, overlay = false } = props;

  const plan = () => store.activeTranscript().plan;
  const loop = computed(()=>store.activeTranscript().loop);
  const outputs = () => store.activeTranscript().outputs;
  const subagents = () => store.activeSessionSubagents();
  const gitFiles = () => store.gitStatus().files;
  const doneSteps = () => plan().filter((s) => s.status === "completed").length;

  return (
    <View
      testID="summary-card"
      class={
        overlay
          ? "w-[288px] flex-1 rounded-lg bg-card border border-border shadow-lg flex-col overflow-hidden"
          : "w-[288px] border-l border-divider bg-card/40 flex-col overflow-hidden"
      }
    >
      <View class="h-9 px-3 border-b border-divider flex-row items-center justify-between">
        <View class="flex-row items-center gap-1.5">
          <Icon name="listTodo" size={13} tone="muted" />
          <Text class="text-foreground text-xs font-semibold">Summary</Text>
        </View>
        <Button
          testID="summary-close-btn"
          class={ICON_BTN_24}
          onPress={() => store.toggleSummary()}
        >
          <Icon name="x" size={12} tone="muted" />
        </Button>
      </View>

      <Scroll class="flex-1" contentClass="p-3 gap-4">
        {/* Goals / Plan */}
        <View class="gap-1.5">
          <View class="flex-row items-center justify-between">
            <Text class={EYEBROW}>Goals</Text>
            {plan().length > 0 ? (
              <Text class="text-muted-foreground text-[11px]">
                {`${doneSteps()}/${plan().length}`}
              </Text>
            ) : null}
          </View>
          {plan().length === 0 ? (
            <Text class="text-muted-foreground text-xs">
              Waiting for the agent to outline a plan.
            </Text>
          ) : (
            <View class="gap-1">
              {plan().map((step) => (
                <View class="flex-row items-start gap-1.5">
                  <Icon
                    name={
                      step.status === "completed"
                        ? "circleCheck"
                        : step.status === "in_progress"
                          ? "circleDot"
                          : "circle"
                    }
                    size={12}
                    tone={
                      step.status === "completed"
                        ? "ok"
                        : step.status === "in_progress"
                          ? "primaryInk"
                          : "muted"
                    }
                  />
                  <Text
                    class={
                      step.status === "completed"
                        ? "text-muted-foreground text-xs line-through flex-1"
                        : "text-foreground text-xs flex-1"
                    }
                  >
                    {step.content}
                  </Text>
                </View>
              ))}
            </View>
          )}
        </View>

        {loop() ? <LoopSection store={store} row={loop()!}/> : null}

        {/* Subagents */}
        <View class="gap-1.5 pt-2 border-t border-divider">
          <View class="flex-row items-center justify-between">
            <Text class={EYEBROW}>Subagents</Text>
            {subagents().length > 0 ? (
              <Text class="text-muted-foreground text-[11px]">{`${subagents().length}`}</Text>
            ) : null}
          </View>
          {subagents().length === 0 ? (
            <Text class="text-muted-foreground text-xs">No subagents spawned in this chat.</Text>
          ) : (
            <View class="gap-1">
              {subagents().map((child) => (
                <Button
                  class="px-2 py-1 rounded-md hover:bg-row-hover flex-row items-center justify-between gap-2"
                  onPress={() =>
                    store.openSubagentInReference(
                      child.sessionId,
                      child.title || child.name,
                      child.vendor,
                    )
                  }
                >
                  <Text class="text-foreground text-xs truncate flex-1">
                    {child.title || child.name || child.sessionId.slice(0, 8)}
                  </Text>
                  <Text class="text-muted-foreground text-[11px]">{child.vendor}</Text>
                </Button>
              ))}
            </View>
          )}
        </View>

        {/* Outputs (files written/edited) */}
        <View class="gap-1.5 pt-2 border-t border-divider">
          <View class="flex-row items-center justify-between">
            <Text class={EYEBROW}>Outputs</Text>
            {outputs().length > 0 ? (
              <Text class="text-muted-foreground text-[11px]">{`${outputs().length}`}</Text>
            ) : null}
          </View>
          {outputs().length === 0 ? (
            <Text class="text-muted-foreground text-xs">No files written or edited yet.</Text>
          ) : (
            <View class="gap-1">
              {outputs().map((out) => (
                <Button
                  class="px-2 py-1 rounded-md hover:bg-row-hover flex-row items-center justify-between gap-2"
                  onPress={() => void store.openFileInReference(out.path, out.line)}
                >
                  <View class="flex-row items-center gap-1.5 flex-1">
                    <Icon name="fileEdit" size={12} tone="muted" />
                    <Text class="text-foreground text-xs truncate flex-1">
                      {basenameOf(out.path)}
                    </Text>
                  </View>
                  <Text class="text-muted-foreground text-[11px]">{out.operation}</Text>
                </Button>
              ))}
            </View>
          )}
        </View>

        {/* Git Working Tree (shown when dirty, matching kax.git-panel section) */}
        {gitFiles().length > 0 ? (
          <View class="gap-1.5 pt-2 border-t border-divider">
            <View class="flex-row items-center justify-between">
              <Text class={EYEBROW}>
                {`Git · ${store.gitStatus().branch || "HEAD"}`}
              </Text>
              <Button
                class="px-1.5 py-0.5 rounded hover:bg-row-hover"
                onPress={() => store.openDiffInReference(null)}
              >
                <Text class="text-primary-ink text-[11px]">Diff</Text>
              </Button>
            </View>
            <View class="gap-0.5">
              {gitFiles()
                .slice(0, 8)
                .map((f) => (
                  <Button
                    class="px-2 py-1 rounded-md hover:bg-row-hover flex-row items-center justify-between gap-2"
                    onPress={() => store.openDiffInReference(f.path)}
                  >
                    <Text class="text-foreground text-xs truncate flex-1">
                      {basenameOf(f.path)}
                    </Text>
                    <Text class="text-warn text-[11px] font-mono">{f.code}</Text>
                  </Button>
                ))}
            </View>
          </View>
        ) : null}
      </Scroll>
    </View>
  );
}
