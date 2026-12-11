import { Scroll, View } from "nsh";
import { Button } from "nsh/base";
import type { TranscriptRound } from "../../transcript";

/**
 * 28px (`w-7`) vertical dot rail down the left edge of the transcript pane
 * mirroring `packages/client/src/components/transcript/RoundNav.tsx`.
 * One clickable dot per user round; active dot is enlarged, error rounds tint `destructive`.
 */
export function RoundNav(props: {
  rounds: () => TranscriptRound[];
  activeRoundIndex: () => number;
  running: () => boolean;
  onSelectRound: (index: number) => void;
}) {
  const { rounds, activeRoundIndex, running, onSelectRound } = props;

  return (
    <View>
      {rounds().length > 0 ? (
        <View
          testID="round-nav-rail"
          class="w-7 h-full py-3 items-center"
        >
          <Scroll class="flex-1 w-full" contentClass="items-center gap-2 py-1">
            {rounds().map((round, idx) => {
              const isLast = idx === rounds().length - 1;
              const active = () => activeRoundIndex() === round.index;
              const dotClass = () => {
                if (round.hasError) {
                  return active() ? "w-2.5 h-2.5 rounded-full bg-destructive" : "w-2 h-2 rounded-full bg-destructive/70";
                }
                if (isLast && running()) {
                  return "w-2.5 h-2.5 rounded-full bg-primary";
                }
                if (active()) {
                  return "w-2.5 h-2.5 rounded-full bg-foreground";
                }
                return "w-1.5 h-1.5 rounded-full bg-muted-foreground/45";
              };

              return (
                <Button
                  testID={`round-dot-${round.index}`}
                  class="w-6 h-5 rounded-md items-center justify-center hover:bg-row-hover"
                  onPress={() => onSelectRound(round.index)}
                >
                  <View class={dotClass()} />
                </Button>
              );
            })}
          </Scroll>
        </View>
      ) : null}
    </View>
  );
}
