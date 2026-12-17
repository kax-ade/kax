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
export const RINGING_GLOW = 0.8;
/** Sparks rise from this glow (Medium) up. */
export const SPARKING_GLOW = 0.2;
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
export const DIAL_INSET_PX = 14;

/** How brightly a level lights the panel (`EFFORT_GLOW`); Auto and unknown levels are dark. */
export function glowOf(level: string | null): number {
  return level && Object.hasOwn(EFFORT_GLOW, level) ? EFFORT_GLOW[level as keyof typeof EFFORT_GLOW] : 0;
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
export interface SparkSource {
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
function drawSparks(context: SparkCanvas, sparks: Spark[], dt: number): void {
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

/** Drawing operations shared by the browser and native canvases. */
interface SparkCanvas {
  globalAlpha: number | object;
  fillStyle: string | object;
  shadowColor: string;
  shadowBlur: number;
  beginPath(): void;
  arc(x: number, y: number, radius: number, start: number, end: number): void;
  fill(): void;
}

/** One particle pool per open dial. Keep existing sparks alive as the thumb moves. */
export function createSparks() {
  const sparks: Spark[] = [];
  let owed = 0;
  return (context: SparkCanvas, seconds: number, source: SparkSource, width: number, trackY: number, colors: string[]) => {
    const dt = Math.max(0, Math.min(LONGEST_FRAME_S, seconds));
    owed += (SPARK_RATE + SPARK_RATE_BY_GLOW * source.glow ** 2) * dt;
    addSparks(sparks, Math.floor(owed), source, width, trackY, colors);
    owed -= Math.floor(owed);
    drawSparks(context, sparks, dt);
  };
}
