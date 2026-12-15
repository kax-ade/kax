import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Input } from "../../ui/Input";
import { common } from "../../../../packages/client/src/i18n/catalogs/en/common";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { AgentQuestionView } from "../../../../packages/client/src/components/agentQuestions";
import type { KaxStore } from "../../store";

const labels = session.question;
const supported = (q: AgentQuestionView) => q.kind === "select" || q.kind === "multi_select";

export function AgentQuestionCard(props: {store: KaxStore; maxHeight: number}) {
  const store = props.store;
  const state = store.question;
  const target = store.questionTarget;
  const armed = signal<string|null>(null);
  const picks = signal(new Map<string,Set<string>>());
  const other = signal(new Map<string,string>());
  const notes = signal("");
  const sent = () => store.sentPrompts().has(target() ?? "");
  const disabled = () => !target() || sent();

  effect(() => {
    store.questionIdentity();
    picks.set(new Map());
    other.set(new Map());
    notes.set("");
  });
  effect(() => {
    const id = target();
    armed.set(null);
    if (!id) return;
    const timer = setTimeout(() => armed.set(id), 400);
    return () => clearTimeout(timer);
  });

  function toggle(q: AgentQuestionView, id: string) {
    if (disabled()) return;
    picks.update(prev => {
      const selected = new Set(q.kind === "select" ? [] : prev.get(q.id));
      if (selected.has(id)) selected.delete(id);
      else selected.add(id);
      return new Map(prev).set(q.id, selected);
    });
  }

  const reply = computed(() => {
    const answers = state().questions.flatMap(q => {
      if (!supported(q)) return [];
      const optionIds = q.options.filter(o => picks().get(q.id)?.has(o.id)).map(o => o.id);
      const text = q.allowOther ? other().get(q.id)?.trim() : "";
      if (!optionIds.length && !text) return [];
      return [{questionId:q.id, optionIds, ...(text ? {other:text} : {})}];
    });
    const note = state().allowNotes ? notes().trim() : "";
    return answers.length || note
      ? {outcome:"answered" as const, answers, ...(note ? {notes:note} : {})} : null;
  });

  function status() {
    const {resolution,withdrawal} = state();
    if (resolution) {
      const name = resolution.local
        ? common.attribution.localUnverified.replace("{{name}}",()=>resolution.name) : resolution.name;
      return (resolution.outcome === "skipped" ? labels.skippedBy : labels.answeredBy).replace("{{name}}",()=>name);
    }
    if (withdrawal) return labels.withdrawn.replace("{{reason}}",()=>withdrawal.reason);
    return store.decisionBlock();
  }

  return <View class="items-center px-4">
    {state().pending ? <View class="w-full max-w-[800px] my-2 rounded-md border border-border bg-muted px-3 py-2 gap-2"
      style={{maxHeight:props.maxHeight}}>
      <Text class="text-sm font-semibold text-foreground">{labels.title.replace("{{tool}}",()=>state().vendorTool)}</Text>
      <Scroll class="shrink min-h-0" contentClass="gap-3">
        {state().questions.map(q => <View class="gap-1">
          {q.header ? <Text class="text-xs text-muted-foreground">{q.header}</Text> : null}
          <Text class="text-sm font-medium text-foreground">{q.prompt}</Text>
          {supported(q) ? q.options.map(o => <Button testID={`pick-${q.id}-${o.id}`}
            disabled={disabled()} onPress={()=>toggle(q,o.id)} class="flex-row items-start rounded gap-2 hover:bg-accent py-1">
            <Text class="text-sm text-foreground">{q.kind === "select"
              ? (picks().get(q.id)?.has(o.id) ? "●" : "○")
              : (picks().get(q.id)?.has(o.id) ? "☑" : "☐")}</Text>
            <View class="flex-1 gap-1">
              <Text class="text-sm text-foreground">{o.label}</Text>
              {o.description ? <Text class="text-xs text-muted-foreground">{o.description}</Text> : null}
              {o.preview ? <Text class="text-xs font-mono text-muted-foreground">{o.preview}</Text> : null}
            </View>
          </Button>) : <Text class="text-xs text-muted-foreground">{labels.unknownKind}</Text>}
          {q.allowOther && supported(q) ? <View class="gap-1">
            <Text class="text-xs text-muted-foreground">{labels.other}</Text>
            <Input testID={`other-${q.id}`} accessibilityLabel={labels.other} disabled={disabled()}
              class="h-8 px-2 text-sm text-foreground bg-background rounded border border-border"
              value={other().get(q.id) ?? ""} onChange={e=>other.update(m=>new Map(m).set(q.id,e.value))}/>
          </View> : null}
        </View>)}
        {state().allowNotes ? <View class="gap-1">
          <Text class="text-xs text-muted-foreground">{labels.notes}</Text>
          <Input testID="question-notes" multiline accessibilityLabel={labels.notes} disabled={disabled()}
            class="h-12 px-2 py-1 text-sm text-foreground bg-background rounded border border-border"
            value={notes()} onChange={e=>notes.set(e.value)}/>
        </View> : null}
      </Scroll>
      {target() ? <View class="flex-row justify-end gap-2">
        <Button testID="question-skip" disabled={disabled() || armed() !== target()}
          class="rounded-md h-8 justify-center px-3 hover:bg-accent disabled:opacity-40"
          onPress={()=>store.answerQuestion(armed(),{outcome:"skipped",answers:[]})}>
          <Text class="text-xs text-foreground">{labels.skip}</Text>
        </Button>
        <Button testID="question-send" disabled={disabled() || !reply()}
          class="rounded-md h-8 justify-center px-3 bg-primary disabled:opacity-40"
          onPress={()=>{ const value = reply(); if (value) store.answerQuestion(target(),value); }}>
          <Text class="text-xs text-primary-foreground font-semibold">{sent() ? labels.sending : labels.send}</Text>
        </Button>
      </View> : <Text class="text-xs text-muted-foreground">{status()}</Text>}
    </View> : null}
  </View>;
}
