import { Text, View } from "nsh";
import { settingsLabels } from "../locale";
import type { KaxStore } from "../store";

export function ExperimentalBadge(props:{store:KaxStore}) {
  return <View class="shrink-0 rounded border border-border px-1 py-0.5">
    <Text class="text-muted-foreground text-[10px] whitespace-nowrap">{settingsLabels(props.store.settings().locale).experiments.badge}</Text>
  </View>;
}
