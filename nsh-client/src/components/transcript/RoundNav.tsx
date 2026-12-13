import { reduceMotion, Scroll, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { formatTurnTimestamp } from "../../ui/tokens";
import type { TranscriptRound } from "../../transcript";

/**
 * 28px (`w-7`) vertical dot rail down the left edge of the transcript pane
 * mirroring `packages/client/src/components/transcript/RoundNav.tsx`.
 * One clickable dot per user round; active dot is enlarged, error rounds tint `destructive`.
 */
export function RoundNav(props: {
  rounds: () => TranscriptRound[];
  visibleRounds: () => ReadonlySet<number>;
  running: () => boolean;
  onSelectRound: (index: number) => void;
}) {
  const { rounds, visibleRounds, running, onSelectRound } = props;

  return (
    <View>
      {rounds().length > 0 ? (
        <View
          testID="round-nav-rail"
          class="w-7 h-full py-3 items-center justify-center"
        >
          <Scroll class="max-h-full w-full" contentClass="items-center gap-1.5 py-3">
            {rounds().map((round, idx) => {
              const isLast = idx === rounds().length - 1;
              const active = () => visibleRounds().has(round.index);
              const dotClass = () => {
                const fill = isLast && running() ? (reduceMotion() ? "bg-muted-foreground" : "bg-muted-foreground animate-pulse")
                  : round.hasError ? "bg-destructive" : active() ? "bg-foreground/70" : "bg-muted-foreground/40";
                const hover = round.hasError ? "group-hover:bg-destructive/70 group-focus-visible:bg-destructive/70"
                  : "group-hover:bg-foreground group-focus-visible:bg-foreground";
                return `${active() ? "w-2 h-2" : "w-1.5 h-1.5"} rounded-full ${fill} ${hover}`;
              };

              return (
                <Button
                  testID={`round-dot-${round.index}`}
                  accessibilityLabel={round.label}
                  tooltip={<Tooltip placement="right" class="w-80 px-3 py-2 gap-1.5 rounded-md bg-popover border border-border shadow-md">
                    {round.ts ? <Text class="text-xs text-muted-foreground">{formatTurnTimestamp(round.ts)}</Text> : null}
                    <View>
                      <Text class="text-[11px] text-muted-foreground font-medium">Question</Text>
                      <Text class="text-popover-foreground text-xs leading-4 max-h-12 overflow-hidden">{round.prompt || round.label}</Text>
                    </View>
                    <View>
                      <Text class="text-[11px] text-muted-foreground font-medium">Final answer</Text>
                      {round.answer ? (
                        <Text class="text-popover-foreground text-xs leading-4 max-h-20 overflow-hidden">{round.answer}</Text>
                      ) : <Text class="text-muted-foreground text-xs italic">{isLast && running() ? "Still working…" : "No final answer"}</Text>}
                    </View>
                  </Tooltip>}
                  class="group w-full h-4 rounded-sm items-center justify-center"
                  onPress={() => onSelectRound(round.index)}
                >
                  <View testID={`round-mark-${round.index}`} class={dotClass()} />
                </Button>
              );
            })}
          </Scroll>
        </View>
      ) : null}
    </View>
  );
}
