import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FONT_MONO } from "../../fonts";
import type { KaxStore } from "../../store";
import type { ToolResultDetail } from "../../transcript";
import type { TranscriptEntry } from "../../types";
import { Icon, type IconName } from "../../ui/icons";
import { basenameOf } from "../../workspace";

interface ToolDescription {
  icon: IconName;
  verb: string;
  target: string;
  isCommand: boolean;
}

export function describeToolCall(entry: TranscriptEntry): ToolDescription {
  const rawName = (entry.toolName || entry.title || "tool").trim();
  const lower = rawName.toLowerCase();

  if (lower.includes("bash") || lower.includes("command") || lower.includes("exec") || lower.includes("shell")) {
    let cmd = entry.text;
    try {
      const parsed = JSON.parse(entry.text) as Record<string, unknown>;
      if (typeof parsed.command === "string") cmd = parsed.command;
      else if (typeof parsed.CommandLine === "string") cmd = parsed.CommandLine;
    } catch {
      // plain string
    }
    const firstLine = cmd.split(/\r?\n/)[0].trim();
    return {
      icon: "terminal",
      verb: "Ran",
      target: firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine || rawName,
      isCommand: true,
    };
  }

  if (lower.includes("write") || lower.includes("create")) {
    return {
      icon: "fileEdit",
      verb: "Created",
      target: entry.filePath ? basenameOf(entry.filePath) : rawName,
      isCommand: false,
    };
  }

  if (lower.includes("edit") || lower.includes("patch") || lower.includes("replace")) {
    return {
      icon: "fileEdit",
      verb: "Edited",
      target: entry.filePath ? basenameOf(entry.filePath) : rawName,
      isCommand: false,
    };
  }

  if (lower.includes("read") || lower.includes("view") || lower.includes("open")) {
    return {
      icon: "fileCode",
      verb: "Read",
      target: entry.filePath
        ? entry.fileLine
          ? `${basenameOf(entry.filePath)}:${entry.fileLine}`
          : basenameOf(entry.filePath)
        : rawName,
      isCommand: false,
    };
  }

  if (lower.includes("search") || lower.includes("grep") || lower.includes("find")) {
    return {
      icon: "search",
      verb: "Searched",
      target: entry.filePath ? basenameOf(entry.filePath) : rawName,
      isCommand: false,
    };
  }

  return {
    icon: "wrench",
    verb: "Called",
    target: entry.filePath ? basenameOf(entry.filePath) : rawName,
    isCommand: false,
  };
}

/**
 * Quiet single-line tool call row (`docs/design-system.md` §"Tool rows"):
 * - Collapsed: ONE quiet sans-serif line (icon + past-tense verb + short target), no card box.
 * - Expanded: clean card with monospace input + paired output (folded with "Show full output").
 * - Failed calls tint ONLY the exit/failure badge in `destructive`.
 */
export function QuietToolCallRow(props: {
  store: KaxStore;
  entry: TranscriptEntry;
  result?: ToolResultDetail;
}) {
  const { store, entry, result } = props;
  const expanded = signal(false);
  const fullOutput = signal(false);
  const desc = describeToolCall(entry);
  const failed = result?.isError === true;

  return (
    <View testID={`tool-row-${entry.id}`} class="w-full gap-1">
      <View class="flex-row items-center justify-between gap-2">
        <Button
          testID={`tool-toggle-${entry.id}`}
          class="flex-1 py-1 px-1.5 rounded-md hover:bg-row-hover flex-row items-center gap-1.5"
          onPress={() => expanded.update((v) => !v)}
        >
          <Icon name={desc.icon} size={13} tone="muted" />
          <Text class="text-muted-foreground text-xs font-medium">{desc.verb}</Text>
          <Text class="text-foreground text-xs truncate flex-1">{desc.target}</Text>
          {failed ? (
            <Text class="text-destructive text-[11px] font-medium">
              {typeof result?.exitCode === "number" ? `Exit code ${result.exitCode}` : "Failed"}
            </Text>
          ) : null}
          <Icon name={expanded() ? "chevronDown" : "chevronRight"} size={12} tone="muted" />
        </Button>

        {entry.filePath ? (
          <Button
            testID={`tool-open-file-${entry.id}`}
            class="px-2 py-0.5 rounded-md hover:bg-row-hover"
            onPress={() => void store.openFileInReference(entry.filePath!, entry.fileLine)}
          >
            <Text class="text-primary-ink text-[11px] font-medium">
              {entry.fileLine
                ? `Open ${basenameOf(entry.filePath)}:${entry.fileLine}`
                : `Open ${basenameOf(entry.filePath)}`}
            </Text>
          </Button>
        ) : null}
      </View>

      {expanded() ? (
        <View
          selectable
          class="ml-3 p-2.5 rounded-md bg-card border border-border gap-2"
        >
          <View class="gap-1">
            <Text class="text-muted-foreground text-[11px] font-medium">Input</Text>
            <Text
              style={{ fontFamily: FONT_MONO }}
              class="text-foreground/90 text-xs line-clamp-12"
            >
              {entry.text}
            </Text>
          </View>

          {result ? (
            <View class="pt-2 border-t border-divider gap-1">
              <View class="flex-row items-center justify-between">
                <Text class="text-muted-foreground text-[11px] font-medium">Output</Text>
                {failed ? (
                  <Text class="text-destructive text-[11px] font-medium">
                    {typeof result.exitCode === "number"
                      ? `Exit code ${result.exitCode}`
                      : "Failed"}
                  </Text>
                ) : null}
              </View>
              <Text
                style={{ fontFamily: FONT_MONO }}
                class={
                  fullOutput()
                    ? "text-foreground/90 text-xs"
                    : "text-foreground/90 text-xs line-clamp-8"
                }
              >
                {result.text}
              </Text>
              {result.text.split("\n").length > 8 ? (
                <Button
                  class="self-start px-2 py-0.5 rounded bg-accent hover:bg-row-selected"
                  onPress={() => fullOutput.update((v) => !v)}
                >
                  <Text class="text-foreground text-[11px]">
                    {fullOutput() ? "Fold output" : "Show full output"}
                  </Text>
                </Button>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Consecutive tool calls folded under one quiet group line (`ToolRun.tsx` parity):
 * - 1 call renders directly as `QuietToolCallRow`.
 * - 2+ consecutive calls fold under `"Ran N commands"` / `"Used N tools"`, expandable on click.
 */
export function ToolRunBlock(props: {
  store: KaxStore;
  calls: TranscriptEntry[];
  results: Record<string, ToolResultDetail>;
}) {
  const { store, calls, results } = props;
  const open = signal(false);

  if (calls.length === 1) {
    const c = calls[0];
    return (
      <QuietToolCallRow
        store={store}
        entry={c}
        result={results[c.toolCallId || c.id]}
      />
    );
  }

  const descriptions = calls.map(describeToolCall);
  const allCommands = descriptions.every((d) => d.isCommand);
  const cmdCount = descriptions.filter((d) => d.isCommand).length;
  const editCount = descriptions.filter((d) => d.verb === "Edited" || d.verb === "Created").length;
  const readCount = descriptions.filter((d) => d.verb === "Read").length;
  const searchCount = descriptions.filter((d) => d.verb === "Searched").length;
  const otherCount = calls.length - cmdCount - editCount - readCount - searchCount;
  const parts: string[] = [];
  if (cmdCount > 0) parts.push(`Ran ${cmdCount} ${cmdCount === 1 ? "command" : "commands"}`);
  if (editCount > 0) parts.push(`${parts.length ? "edited" : "Edited"} ${editCount} ${editCount === 1 ? "file" : "files"}`);
  if (readCount > 0) parts.push(`${parts.length ? "read" : "Read"} ${readCount} ${readCount === 1 ? "file" : "files"}`);
  if (searchCount > 0) parts.push(`${parts.length ? "searched" : "Searched"} ${searchCount} ${searchCount === 1 ? "query" : "queries"}`);
  if (otherCount > 0) parts.push(`${parts.length ? "used" : "Used"} ${otherCount} ${otherCount === 1 ? "tool" : "tools"}`);

  const anyFailed = calls.some((c) => results[c.toolCallId || c.id]?.isError === true);
  const heading = parts.length > 0 ? parts.join(", ") : `Used ${calls.length} tools`;

  return (
    <View testID={`tool-run-group-${calls[0].id}`} class="w-full gap-1">
      <Button
        testID={`tool-run-toggle-${calls[0].id}`}
        class="w-full py-1 px-1.5 rounded-md hover:bg-row-hover flex-row items-center gap-1.5"
        onPress={() => open.update((v) => !v)}
      >
        <Icon name={allCommands ? "terminal" : "wrench"} size={13} tone="muted" />
        <Text class="text-muted-foreground text-xs font-medium">{heading}</Text>
        {anyFailed ? (
          <Text class="text-destructive text-[11px] font-medium">some failed</Text>
        ) : null}
        <Icon name={open() ? "chevronDown" : "chevronRight"} size={12} tone="muted" />
      </Button>

      {open() ? (
        <View class="ml-3 pl-2.5 border-l border-border/60 gap-1">
          {calls.map((c) => (
            <QuietToolCallRow
              store={store}
              entry={c}
              result={results[c.toolCallId || c.id]}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}
