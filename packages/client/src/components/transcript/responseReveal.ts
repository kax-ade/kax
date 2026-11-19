import { createContext, useLayoutEffect, useRef, useState } from "react";
import type { SessionEventMsg } from "@cadre/protocol";

const EMPTY = new Map<number, number>();
export const ResponseRevealContext = createContext<ReadonlyMap<number, number>>(EMPTY);

/** Only the live ring can trigger a reveal. The initial roster watermark covers attach replay. */
export function useResponseReveal(
  key: string,
  live: readonly SessionEventMsg[] | undefined,
  lastSeq: number,
): ReadonlyMap<number, number> {
  const high = useRef<{ key: string; seq: number } | undefined>(undefined);
  const [batch, setBatch] = useState<{ key: string; seqs: ReadonlyMap<number, number> } | undefined>(undefined);
  useLayoutEffect(() => {
    if (live === undefined) {
      high.current = undefined;
      setBatch(undefined);
      return;
    }
    const tail = live.at(-1)?.seq ?? -1;
    const previous = high.current;
    if (previous?.key !== key) {
      high.current = { key, seq: Math.max(lastSeq, tail) };
      setBatch(undefined);
      return;
    }
    const seqs: number[] = [];
    for (let i = live.length - 1; i >= 0; i -= 1) {
      const event = live[i]!;
      if (event.seq <= previous.seq) break;
      if (event.event.kind === "assistant_text") seqs.push(event.seq);
    }
    previous.seq = Math.max(previous.seq, lastSeq, tail);
    if (seqs.length > 0) {
      const until = performance.now() + 800;
      setBatch((current) => {
        const next = new Map(current?.key === key ? current.seqs : undefined);
        for (const seq of seqs) next.set(seq, until);
        return { key, seqs: next };
      });
    }
  }, [key, live, lastSeq]);

  useLayoutEffect(() => {
    if (!batch) return;
    const deadline = Math.min(...batch.seqs.values());
    const timer = window.setTimeout(() => {
      setBatch((current) => {
        if (current !== batch) return current;
        const next = new Map([...batch.seqs].filter(([, until]) => until > deadline));
        return next.size > 0 ? { key: batch.key, seqs: next } : undefined;
      });
    }, Math.max(0, deadline - performance.now()));
    return () => window.clearTimeout(timer);
  }, [batch]);
  return live !== undefined && batch?.key === key ? batch.seqs : EMPTY;
}
