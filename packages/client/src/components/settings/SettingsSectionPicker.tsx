import { useLayoutEffect, useRef, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";

export function SettingsSectionPicker({ value, label, choices }: {
  value: string;
  label: string;
  choices: readonly { value: string; label: string; onSelect: () => void }[];
}) {
  const host = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const frame = host.current?.closest<HTMLElement>(".settings-frame");
    if (frame === null || frame === undefined) return;
    const measure = () => {
      const width = frame.getBoundingClientRect().width;
      setCompact(width > 0 && width <= 576);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={host} className="settings-compact-nav flex-1">
      {compact ? (
        <Select value={value} onValueChange={(next) => choices.find((choice) => choice.value === next)?.onSelect()}>
          <SelectTrigger aria-label={label} className="w-full min-w-0">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {choices.map((choice) => <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>)}
          </SelectContent>
        </Select>
      ) : null}
    </div>
  );
}
