import type { ReactNode } from "react";
import { cn } from "../../lib/utils.js";
import { Item, ItemActions, ItemContent } from "../ui/item.js";

/** Executable choices keep their details and editor within a fixed-height row. */
export function ConfigurationChoice({ name, value, title, titleHint, detail, checked, disabled, onChange, action, editor }: {
  name: string;
  value: string;
  title: string;
  titleHint?: string;
  detail?: ReactNode;
  checked: boolean;
  disabled: boolean;
  onChange: () => void;
  action?: ReactNode;
  editor?: ReactNode;
}) {
  return <Item size="sm" data-configuration-choice={value} className={cn("h-16 min-w-0 flex-nowrap gap-3 px-2 py-0", checked && "bg-accent/50")}>
    <ItemContent>
      <label className="flex min-w-0 items-start gap-2 text-xs">
        <input type="radio" className="mt-0.5 shrink-0" name={name} value={value} checked={checked} disabled={disabled} onChange={onChange} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 font-medium">{title}</span>
            {titleHint ? <span className="truncate text-muted-foreground" title={titleHint}>{titleHint}</span> : null}
          </span>
          {!editor && detail ? <span title={typeof detail === "string" ? detail : undefined} className="mt-1 block line-clamp-2 break-words text-xs text-muted-foreground">{detail}</span> : null}
        </span>
      </label>
      {editor ? <div className="h-8 min-w-0 pl-5">{checked ? editor : null}</div> : null}
    </ItemContent>
    {action ? <ItemActions>{action}</ItemActions> : null}
  </Item>;
}
