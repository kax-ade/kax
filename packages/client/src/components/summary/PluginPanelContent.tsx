import { useId, useState } from "react";
import { Circle, CircleCheck, CircleDot, CircleHelp, CircleX, ExternalLink, FileDiff, GitBranch, GitCommitHorizontal, Hash, RefreshCw } from "lucide-react";
import type { PluginPanelDocumentMsg, PluginPanelRow, PluginPanelSection } from "@cadre/protocol/plugin-panel";
import { useT, type MessageKey } from "../../i18n/index.js";
import { usePlatform } from "../../platform/context.js";
import { cn } from "../../lib/utils.js";
import { buttonVariants } from "../ui/button.js";
import { FOCUS_RING } from "../ui/focus.js";
import { Overflow, Row, Section, SectionGroup, SectionHeading } from "./SectionKit.js";
import { DisclosureBody } from "../ui/DisclosureBody.js";
import { Tooltip } from "../ui/tooltip.js";

const ICONS = {
  "git-branch": GitBranch, "git-commit": GitCommitHorizontal, "file-diff": FileDiff, "external-link": ExternalLink, "circle-dot": CircleDot, hash: Hash,
  circle: Circle, "circle-check": CircleCheck, "circle-x": CircleX,
} satisfies Record<NonNullable<PluginPanelRow["icon"]>, unknown>;
type Text = PluginPanelRow["text"];

export function PluginPanelContent({ document, namespace, onAction }: {
  document: PluginPanelDocumentMsg; namespace: string; onAction?(id: string): void;
}) {
  const tr = useT();
  const platform = usePlatform();
  // A plugin's `values` are interpolation values, never i18next options: `returnObjects` would hand
  // React a catalog subtree. Forced off, and anything that is still not a string falls back to the key.
  // A message must name a leaf string; a key naming a catalog subtree shows the key itself.
  const text = (label: Text) => {
    if (typeof label === "string") return label;
    const subtree: unknown = tr(label.message as MessageKey, { returnObjects: true });
    if (typeof subtree !== "string") return label.message;
    return tr(label.message as MessageKey, { ...label.values, returnObjects: false });
  };
  const row = (item: PluginPanelRow) => {
    const Icon = item.icon === undefined ? undefined : ICONS[item.icon];
    const action = item.action;
    const url = action !== undefined && "url" in action ? httpUrl(action.url) : undefined;
    const open = action === undefined || onAction === undefined ? undefined : "id" in action ? () => onAction(action.id) : url === undefined ? undefined : () => { void platform.openExternal(url).catch(() => undefined); };
    // The built-in sections' states: the current step accented, a finished goal muted and struck,
    // a finished subagent muted.
    const highlight = item.emphasis === "highlight";
    const struck = item.emphasis === "struck";
    const muted = struck || item.emphasis === "muted";
    return (
      <Row
        key={item.id}
        testId="plugin-panel-row"
        data={{ "panel-row": item.id, ...(item.emphasis === undefined ? {} : { "panel-emphasis": item.emphasis }) }}
        title={url ?? text(item.tooltip ?? item.text)}
        onOpen={open}
        className={cn(highlight && "bg-accent font-medium text-foreground", muted && "text-muted-foreground")}
        ariaCurrent={highlight ? "step" : undefined}
      >
        {Icon === undefined ? null : <Icon aria-hidden className={cn("size-3.5 shrink-0", item.iconTone === "positive" ? "text-ok" : item.iconTone === "negative" ? "text-destructive" : highlight ? "text-primary-ink" : "text-muted-foreground")} />}
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate", item.mono && "font-mono", struck && "line-through")}>{text(item.text)}</span>
          {item.status === undefined ? null : <span className="sr-only">{text(item.status)}</span>}
          {item.detail === undefined ? null : <span className="block truncate text-2xs text-muted-foreground">{text(item.detail)}</span>}
        </span>
        {item.suffix === undefined ? null : <span className="flex shrink-0 gap-1 text-2xs tabular-nums">{item.suffix.map((suffix, index) => <span key={index} className={cn(suffix.mono && "font-mono", suffix.tone === "positive" ? "text-ok" : suffix.tone === "negative" ? "text-destructive" : "text-muted-foreground")}>{text(suffix.text)}</span>)}</span>}
      </Row>
    );
  };
  const refresh = (action: PluginPanelSection["refresh"]) => action === undefined ? undefined : (
    <Tooltip label={text(action.label)} anchorClassName="ml-auto shrink-0"><button type="button" aria-label={text(action.label)} disabled={onAction === undefined} onClick={() => onAction?.(action.id)} className={cn(buttonVariants({ variant: "ghost", size: "icon" }), "h-5 w-5 shrink-0 text-muted-foreground hover:text-foreground [&_svg]:size-3", FOCUS_RING)}><RefreshCw aria-hidden /></button></Tooltip>
  );
  const body = (block: PluginPanelSection) => <>
      {block.lines?.map((line, index) => {
        const Icon = line.icon === undefined ? undefined : ICONS[line.icon];
        return <div key={index} className="flex flex-col gap-0.5 px-1 pb-1">
          <span className="flex min-w-0 items-center gap-1.5">
            {Icon === undefined ? null : <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
            <Tooltip label={text(line.text)} anchorClassName="min-w-0"><span className={cn("min-w-0 truncate text-xs", line.mono && "font-mono")}>{text(line.text)}</span></Tooltip>
          </span>
          {line.meta === undefined ? null : <span className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">{line.meta.map((meta, index) => <Tooltip key={index} label={text(meta)} anchorClassName={index === 0 ? "shrink-0" : "min-w-0"}><span className={index === 0 ? "shrink-0" : "min-w-0 truncate"}>{text(meta)}</span></Tooltip>)}</span>}
        </div>;
      })}
      {block.empty === undefined ? null : <p className={cn("px-1 pb-1 text-xs", block.tone === "negative" ? "text-destructive" : "text-muted-foreground")}>{text(block.empty)}</p>}
      {block.rows === undefined ? null : <Overflow items={block.rows} render={row} />}
      {block.notes?.map((note, index) => <p key={index} className="px-1 pb-1 text-2xs text-muted-foreground">{text(note)}</p>)}
      {block.disclosure === undefined ? null : <PanelDisclosure key={block.disclosure.id} title={text(block.disclosure.title)} rows={block.disclosure.rows} render={row} />}
  </>;
  // The figure beside a title, in the built-in Goals section's own style (`2/5`).
  const badge = (value: PluginPanelSection["badge"]) => value === undefined ? null : (
    <span data-panel-badge className="tabular-nums text-2xs">{text(value)}</span>
  );
  const help = (value: PluginPanelSection["help"]) => value === undefined ? null : (
    <Tooltip label={text(value)} anchorClassName="shrink-0" dismissOnPointerLeave>
      <button type="button" data-panel-help="" aria-label={text(value)} className={cn(
        "grid size-5 place-items-center rounded-sm opacity-0 hover:text-foreground group-hover/disclosure:opacity-100 focus-visible:opacity-100",
        FOCUS_RING,
      )}>
        <CircleHelp className="size-3.5" aria-hidden />
      </button>
    </Tooltip>
  );
  const section = (block: PluginPanelSection, group?: string, flat = false) => {
    // Block IDs are slugs with no `.` (`blockId` in the schema), so this join cannot collide.
    const id = `${namespace}.sections.${group === undefined ? "" : `${group}.`}${block.id}`;
    if (block.heading === "hidden") return <section key={block.id} data-summary-section={id} data-panel-flat-section={flat ? "" : undefined} aria-label={text(block.title)} className="pb-1.5">
      {block.refresh !== undefined ? <div className="flex px-1">{refresh(block.refresh)}</div> : null}
      {body(block)}
    </section>;
    const aside = <>{badge(block.badge)}{help(block.help)}{refresh(block.refresh)}</>;
    return <Section key={block.id} id={id} title={text(block.title)} flat={flat} aside={aside}>{body(block)}</Section>;
  };
  return <div data-cadre-native-panel className="contents">{document.blocks.map((block) => block.kind === "section" ? section(block) : (
    <SectionGroup key={block.id} id={`${namespace}.groups.${block.id}`} title={text(block.title)} aside={refresh(block.refresh)}>{block.sections.map((child) => section(child, block.id, block.layout === "flat"))}</SectionGroup>
  ))}</div>;
}

function httpUrl(value: string): string | undefined {
  try { const url = new URL(value); return (url.protocol === "http:" || url.protocol === "https:") && url.username === "" && url.password === "" ? url.href : undefined; } catch { return undefined; }
}

function PanelDisclosure({ title, rows, render }: { title: string; rows: PluginPanelRow[]; render: (row: PluginPanelRow) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <>
    <SectionHeading title={title} nested open={open} bodyId={id} toggle={() => setOpen((was) => !was)} />
    <DisclosureBody open={open} id={id}><Overflow items={rows} render={render} /></DisclosureBody>
  </>;
}
