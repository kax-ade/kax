import { type CSSProperties, type JSX, type KeyboardEvent, type PointerEvent, type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import { ChevronRight, RotateCcw } from "lucide-react";
import { useT } from "../i18n/index.js";
import { DEFAULT_EFFORT, effortDetail, effortLabel } from "./effort.js";
import { Tooltip } from "./ui/tooltip.js";

/** How brightly each level lights the panel, 0 to 1: one scale, so a model's top level is not lit like Ultra. */
const EFFORT_GLOW = {
  none: 0,
  minimal: 0,
  low: 0.05,
  medium: 0.2,
  high: 0.4,
  xhigh: 0.6,
  max: 0.8,
  ultra: 1,
} as const;
/** From this glow (Max) the thumb sends out rings. */
const RINGING_GLOW = 0.8;
/** Sparks rise from this glow (Medium) up. */
const SPARKING_GLOW = 0.2;
/** Sparks a second at the lowest sparking level, and how many more the glow adds (by its square). */
const SPARK_RATE = 4;
const SPARK_RATE_BY_GLOW = 70;
/** At most this many sparks at once, whatever the frame rate. */
const MAX_SPARKS = 160;
/** A frame longer than this (a hidden window coming back) moves the sparks as if it were this long, in seconds. */
const LONGEST_FRAME_S = 0.05;
/** Above this glow (past Max) the sparks take the warm colours and white, and grow larger. */
const WARM_SPARKS_GLOW = 0.8;
/** The dial's stops sit this far in from its ends, in px: half the thumb. */
const DIAL_INSET_PX = 14;

/** How brightly a level lights the panel (`EFFORT_GLOW`); Auto and unknown levels are dark. */
function glowOf(level: string | null): number {
  return level && Object.hasOwn(EFFORT_GLOW, level) ? EFFORT_GLOW[level as keyof typeof EFFORT_GLOW] : 0;
}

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
/** One spark rising off the dial. */
interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  life: number;
  size: number;
  color: string;
}

/** How far along the dial its fill reaches, and how bright the panel is: what the sparks follow. */
interface SparkSource {
  glow: number;
  reach: number;
}

/** Add `count` sparks along the dial's filled part, `trackY` px down the panel. */
function addSparks(
  sparks: Spark[],
  count: number,
  source: SparkSource,
  width: number,
  trackY: number,
  colors: string[],
) {
  const { glow, reach } = source;
  const warm = glow > WARM_SPARKS_GLOW;
  for (let made = 0; made < count && sparks.length < MAX_SPARKS; made++) {
    sparks.push({
      x: DIAL_INSET_PX + Math.random() * Math.max(10, reach * (width - DIAL_INSET_PX * 2)),
      y: trackY + (Math.random() - 0.5) * 10,
      vx: (Math.random() - 0.5) * 18,
      vy: -(20 + 60 * glow + Math.random() * 40 * glow),
      age: 0,
      life: 0.8 + Math.random() * (0.6 + glow),
      size: 0.8 + Math.random() * (warm ? 2.2 : 1.4),
      color: warm
        ? (colors[Math.floor(Math.random() * colors.length)] ?? colors[0] ?? "white")
        : (colors[0] ?? "white"),
    });
  }
}

/** Move every spark on by `dt` seconds, drop the spent ones, and draw the rest. */
function drawSparks(context: CanvasRenderingContext2D, sparks: Spark[], dt: number): void {
  for (let index = sparks.length - 1; index >= 0; index--) {
    const spark = sparks[index];
    if (!spark) continue;
    spark.age += dt;
    if (spark.age >= spark.life) {
      sparks.splice(index, 1);
      continue;
    }
    spark.x += spark.vx * dt;
    spark.y += spark.vy * dt;
    spark.vx += (Math.random() - 0.5) * 30 * dt;
    const fade = 1 - spark.age / spark.life;
    context.globalAlpha = fade;
    context.fillStyle = spark.color;
    context.shadowColor = spark.color;
    context.shadowBlur = 8;
    context.beginPath();
    context.arc(spark.x, spark.y, spark.size * (0.6 + 0.4 * fade), 0, Math.PI * 2);
    context.fill();
  }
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
    const sparks: Spark[] = [];
    let owed = 0;
    let last = performance.now();
    let frame = 0;
    const tick = (now: number): void => {
      const dt = Math.min(LONGEST_FRAME_S, (now - last) / 1000);
      last = now;
      const { width, height } = element.getBoundingClientRect();
      const scale = devicePixelRatio || 1;
      if (element.width !== Math.round(width * scale)) element.width = Math.round(width * scale);
      if (element.height !== Math.round(height * scale)) element.height = Math.round(height * scale);
      const { glow: level } = source.current;
      owed += (SPARK_RATE + SPARK_RATE_BY_GLOW * level ** 2) * dt;
      addSparks(sparks, Math.floor(owed), source.current, width, height - 26, colors);
      owed -= Math.floor(owed);
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);
      drawSparks(context, sparks, dt);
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

/** The Gear Zero effort dial, using the machine's levels and Cadre's default semantics. */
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
