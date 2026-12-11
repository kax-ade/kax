import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { PlanStep } from "../../types";
import { Icon } from "../../ui/icons";

/**
 * Live collapsible inline plan checklist at the foot of the transcript,
 * mirroring `packages/client/src/components/transcript/RunningPlan.tsx` (#2097)
 * plus `ActivityLine.tsx`.
 */
export function RunningPlan(props: {
  steps: () => PlanStep[];
  activity: () => string | null;
}) {
  const { steps, activity } = props;
  const expanded = signal(true);

  const doneCount = () => steps().filter((s) => s.status === "completed").length;
  const currentIdx = () => steps().findIndex((s) => s.status === "in_progress");
  const currentStep = () => {
    const idx = currentIdx();
    return idx >= 0 ? steps()[idx] : undefined;
  };

  return (
    <View class="w-full">
      {steps().length > 0 || activity() ? (
        <View class="px-4 py-2 w-full items-center">
          <View class="w-full max-w-[800px] gap-1.5">
            {steps().length > 0 ? (
              <View testID="running-plan" class="gap-1">
                <Button
                  testID="running-plan-toggle"
                  class="w-full py-1 px-1.5 rounded-md hover:bg-row-hover flex-row items-center gap-1.5"
                  onPress={() => expanded.update((v) => !v)}
                >
                  <Icon name="listTodo" size={13} tone="muted" />
                  <Text class="text-muted-foreground text-xs font-medium">
                    {`Plan · ${doneCount()}/${steps().length}`}
                  </Text>
                  {!expanded() && currentStep() ? (
                    <Text class="text-foreground text-xs truncate flex-1">
                      {`· ${currentStep()!.content}`}
                    </Text>
                  ) : null}
                  <Icon name={expanded() ? "chevronDown" : "chevronRight"} size={12} tone="muted" />
                </Button>

                {expanded() ? (
                  <View class="ml-2 pl-2.5 border-l border-border/60 gap-0.5">
                    {steps().map((step, idx) => {
                      const isCurrent = idx === currentIdx();
                      const iconName =
                        step.status === "completed"
                          ? "circleCheck"
                          : isCurrent || step.status === "in_progress"
                            ? "circleDot"
                            : "circle";
                      const iconTone =
                        step.status === "completed"
                          ? "ok"
                          : isCurrent
                            ? "primaryInk"
                            : "muted";
                      return (
                        <View
                          class={
                            isCurrent
                              ? "px-1.5 py-0.5 rounded-sm bg-accent flex-row items-center gap-2"
                              : "px-1.5 py-0.5 rounded-sm flex-row items-center gap-2"
                          }
                        >
                          <Icon name={iconName} size={12} tone={iconTone} />
                          <Text
                            class={
                              step.status === "completed"
                                ? "text-muted-foreground text-xs line-through flex-1"
                                : isCurrent
                                  ? "text-foreground text-xs font-medium flex-1"
                                  : "text-foreground/90 text-xs flex-1"
                            }
                          >
                            {step.content}
                          </Text>
                        </View>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            ) : null}

            {activity() ? (
              <View testID="activity-line" class="px-1.5 py-0.5 flex-row items-center gap-1.5">
                <View class="w-1.5 h-1.5 rounded-full bg-ok" />
                <Text class="text-muted-foreground text-xs">{activity()}</Text>
              </View>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}
