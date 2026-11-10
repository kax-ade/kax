import type { EvidenceReceipt } from "./schema.js";
import { EVIDENCE_LIMITS } from "./schema.js";

/** Start-to-start ceiling, plus idle and work-sensitive backoff. No catch-up. */
export function nextFilmDelay(elapsedMs: number, busyMs: number): number {
  return Math.max(EVIDENCE_LIMITS.sampleIntervalMs - elapsedMs, busyMs * 8, elapsedMs * 2, 1);
}

export const filmTime = (receipt: EvidenceReceipt): number => receipt.gameClock?.timeMs ?? receipt.elapsedMs;

/** Up to eight spaced chronological inputs, preferring at most four after the selected moment. */
export function filmPicks(times: readonly number[], picked: number): number[] {
  if (!Number.isInteger(picked) || picked < 0 || picked >= times.length || times.some(time => !Number.isFinite(time))) return [];
  const spaced = (step: -1 | 1): number[] => {
    const found: number[] = []; let last = times[picked];
    for (let at = picked + step; at >= 0 && at < times.length && found.length < EVIDENCE_LIMITS.sheetFrames - 1; at += step) {
      if (Math.abs(times[at] - last) < 90) continue;
      found.push(at); last = times[at];
    }
    return found;
  };
  const before = spaced(-1), after = spaced(1), room = EVIDENCE_LIMITS.sheetFrames - 1;
  const afterCount = Math.min(after.length, Math.max(4, room - before.length));
  return [...before.slice(0, room - afterCount).reverse(), picked, ...after.slice(0, afterCount)];
}
