import { type CSSProperties, type JSX, type KeyboardEvent, type PointerEvent, type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import { ChevronRight, RotateCcw } from "lucide-react";
import { useT } from "../i18n/index.js";
import { DEFAULT_EFFORT, effortDetail, effortLabel } from "./effort.js";
import { Tooltip } from "./ui/tooltip.js";
import { createSparks, DIAL_INSET_PX, glowOf, RINGING_GLOW, SPARKING_GLOW, type SparkSource } from "./effortSparks.js";

/** Where a stop sits along the dial, as CSS. */
function stopAt(index: number, count: number): string {
  const share = count > 1 ? index / (count - 1) : 0;
  return `calc(${DIAL_INSET_PX}px + (100% - ${DIAL_INSET_PX * 2}px) * ${share})`;
}

/** The stop nearest a pointer at `x` (client px) on the dial. */
function stopNear(dial: HTMLElement, x: number, count: number): number {
  const box = dial.getBoundingClientRect();
  const track = Math.max(1, box.width - DIAL_INSET_PX * 2);
  const share = Math.min(1, Math.max(0, (x - box.left - DIAL_INSET_PX) / track));
  return Math.round(share * (count - 1));
}

/** The stop a key moves to from `at` (-1 when none is on the dial), or null for a key the dial does not use. */
function stopForKey(key: string, at: number, count: number): number | null {
  const last = count - 1;
  if (key === "Home") return 0;
  if (key === "End") return last;
  if (key === "ArrowRight" || key === "ArrowUp") return at < 0 ? 0 : Math.min(last, at + 1);
  if (key === "ArrowLeft" || key === "ArrowDown") return at < 0 ? 0 : Math.max(0, at - 1);
  return null;
}

/** One visible stop per effort; the implicit Default shares the first position. */
function EffortDial({
  levels,
  at,
  onStop,
  ref,
  label,
  descriptionId,
  valueText,
  atDefault,
  disabled,
  hiddenDefault,
}: {
  hiddenDefault: boolean;
  levels: readonly string[];
  at: number;
  onStop: (index: number) => void;
  ref?: Ref<HTMLDivElement>;
  label: string;
  descriptionId: string;
  valueText: string;
  atDefault: boolean;
  disabled: boolean;
}): JSX.Element {
  const count = levels.length;
  const position = (index: number) => stopAt(hiddenDefault ? Math.max(0, index - 1) : index, hiddenDefault ? count - 1 : count);
  const near = (element: HTMLElement, x: number) => {
    const index = stopNear(element, x, hiddenDefault ? count - 1 : count);
    return hiddenDefault ? index + 1 : index;
  };
  const move = (index: number): void => {
    if (!disabled && (index !== at || atDefault)) onStop(index);
  };
  const press = (event: PointerEvent<HTMLDivElement>): void => {
    if (disabled || event.button !== 0) return;
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    move(near(event.currentTarget, event.clientX));
  };
  const drag = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      move(near(event.currentTarget, event.clientX));
  };
  const key = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (disabled || count === 0) return;
    const next = stopForKey(event.key, at, count);
    if (next === null) return;
    event.preventDefault();
    move(next);
  };
  return (
    <div
      ref={ref}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled || undefined}
      aria-label={label}
      aria-describedby={descriptionId}
      aria-valuemin={0}
      aria-valuemax={count - 1}
      aria-valuenow={Math.max(0, at)}
      aria-valuetext={valueText}
      data-effort-dial
      className="effort-dial"
      onPointerDown={press}
      onPointerMove={drag}
      onKeyDown={key}
    >
      {at >= 0 && <div className="effort-fill" style={{ width: `calc(${position(at)} + ${DIAL_INSET_PX}px)` }} />}
      {levels.map((level, index) => hiddenDefault && index === 0 ? null : (
        <span
          key={level}
          data-effort-stop={level}
          {...(at >= 0 && index <= at ? { "data-filled": "" } : {})}
          className="effort-stop"
          style={{ left: position(index) }}
        />
      ))}
      {at >= 0 && (
        <div className="effort-thumb" style={{ left: position(at) }}>
          <span className="effort-ring" />
        </div>
      )}
    </div>
  );
}
/** The colours sparks take: the accent first, then the warm ones and white. */
function sparkColors(canvas: HTMLCanvasElement): string[] {
  const style = getComputedStyle(canvas);
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  return [read("--primary", "white"), read("--effort-hot", "white"), read("--effort-peak", "white"), "white"];
}

/** Sparks rising off the dial's fill, more and faster the higher the level; none under Reduce Motion. */
function EffortSparks({ glow, reach }: SparkSource): JSX.Element {
  const [reducedMotion, setReducedMotion] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReducedMotion(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const canvas = useRef<HTMLCanvasElement>(null);
  const source = useRef<SparkSource>({ glow, reach });
  source.current = { glow, reach };
  const sparking = glow >= SPARKING_GLOW;
  useEffect(() => {
    const element = canvas.current;
    if (!element || !sparking || reducedMotion) return;
    const context = element.getContext("2d");
    if (!context) return;
    const colors = sparkColors(element);
    const draw = createSparks();
    let last = performance.now();
    let frame = 0;
    const tick = (now: number): void => {
      const dt = (now - last) / 1000;
      last = now;
      const { width, height } = element.getBoundingClientRect();
      const scale = devicePixelRatio || 1;
      if (element.width !== Math.round(width * scale)) element.width = Math.round(width * scale);
      if (element.height !== Math.round(height * scale)) element.height = Math.round(height * scale);
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);
      draw(context, dt, source.current, width, height - 26, colors);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      context.clearRect(0, 0, element.width, element.height);
    };
  }, [sparking, reducedMotion]);
  return <canvas ref={canvas} className="effort-sparks" aria-hidden />;
}

/** The Gear Zero effort dial, using the machine's levels and Kax's default semantics. */
export function EffortPanel({ levels, current, atDefault, defaultDetail, defaultLevel, modelName, modelPrefix, onModels, onChange, disabled = false }: {
  disabled?: boolean;
  modelPrefix?: ReactNode;
  levels: readonly string[];
  current: string;
  atDefault: boolean;
  defaultDetail: string;
  defaultLevel?: string | undefined;
  modelName?: string | undefined;
  onModels?: (() => void) | undefined;
  onChange: (level: string) => void;
}) {
  const t = useT();
  const descriptionId = useId();
  const dial = useRef<HTMLDivElement>(null);
  const hiddenDefault = defaultLevel === undefined;
  const dialLevels = hiddenDefault ? [DEFAULT_EFFORT, ...levels] : levels;
  const at = dialLevels.indexOf(current);
  const isDefault = atDefault || current === defaultLevel;
  const glow = glowOf(current);
  useEffect(() => { if (!disabled) dial.current?.focus(); }, [disabled]);
  const style = { "--effort-t": glow, "--effort-s": glow } as CSSProperties;
  const detail = isDefault ? defaultDetail : effortDetail(current, t);
  return (
    <div className="effort-panel" style={style} data-hot={glow >= RINGING_GLOW ? "" : undefined}>
      <EffortSparks glow={glow} reach={at >= 0 && levels.length > 1 ? Math.max(0, at - (hiddenDefault ? 1 : 0)) / (levels.length - 1) : 0} />
      <div className="effort-content flex flex-col items-center gap-1 px-2 pb-2 pt-1">
        <div className="flex w-full justify-end">
          <Tooltip label={t("spawn.effort.reset")}>
          <button type="button" className="flex items-center gap-1 rounded-sm px-1.5 py-1 text-2xs text-muted-foreground hover:bg-accent disabled:opacity-35"
            aria-label={t("spawn.effort.reset")} disabled={disabled || isDefault}
            onClick={() => onChange(defaultLevel ?? DEFAULT_EFFORT)}><RotateCcw className="size-3" aria-hidden />{t("spawn.effort.reset")}</button>
          </Tooltip>
        </div>
        <div className="flex max-w-[calc(100%-4rem)] items-baseline justify-center gap-1.5">
          <span key={current} className="effort-label"><span className="effort-label-text text-xl font-medium leading-8 [overflow-wrap:anywhere]">{effortLabel(current, t)}</span></span>
          {current === defaultLevel ? <span className="text-2xs text-muted-foreground">({t("spawn.effort.levels.default").toLocaleLowerCase()})</span> : null}
        </div>
        {modelName ? <Tooltip label={modelName} anchorClassName="max-w-full min-w-0">{onModels ? <button type="button" data-effort-models="" onClick={onModels} className="flex max-w-full min-w-0 items-center gap-1.5 rounded-sm px-2 py-1 text-xs text-muted-foreground hover:bg-accent">{modelPrefix}<span className="truncate">{modelName}</span><ChevronRight className="size-3 shrink-0" aria-hidden /></button> : <span className="flex max-w-full min-w-0 items-center gap-1.5 text-xs text-muted-foreground">{modelPrefix}<span className="truncate">{modelName}</span></span>}</Tooltip> : null}
        <p id={descriptionId} className="min-h-8 text-center text-2xs text-muted-foreground">{detail}</p>
{levels.length > 0 ? <div className="mt-3 w-full"><EffortDial ref={dial} disabled={disabled} hiddenDefault={hiddenDefault} levels={dialLevels} at={at} atDefault={atDefault}
          label={t("spawn.effort.aria")} descriptionId={descriptionId} valueText={effortLabel(current, t)} onStop={(index) => { const next = dialLevels[index]; if (next !== undefined) onChange(next); }} /></div> : null}
      </div>
    </div>
  );
}
