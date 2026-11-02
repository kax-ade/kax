import { useEffect, useLayoutEffect, useState } from "react";

/** Let history, fonts and bottom alignment settle while the transcript still occupies its layout. */
export function useTranscriptFirstPaint(key: string, ready: boolean, available = true): { visible: boolean; loading: boolean } {
  const [opening, setOpening] = useState({ key });
  if (opening.key !== key) setOpening({ key });
  const [phase, setPhase] = useState<{ opening: object; deadline: boolean }>();
  const [visible, setVisible] = useState<object>();
  useEffect(() => {
    const minimum = setTimeout(() => setPhase({ opening, deadline: false }), 200);
    const deadline = setTimeout(() => setPhase({ opening, deadline: true }), 250);
    return () => { clearTimeout(minimum); clearTimeout(deadline); };
  }, [opening]);
  const eligible = phase?.opening === opening && available && (phase.deadline || ready);
  const deadline = phase?.opening === opening && phase.deadline;
  useLayoutEffect(() => {
    if (!eligible || visible === opening) return;
    let cancelled = false;
    let first = 0;
    let second = 0;
    const reveal = () => {
      if (cancelled) return;
      first = requestAnimationFrame(() => {
        second = requestAnimationFrame(() => { if (!cancelled) setVisible(opening); });
      });
    };
    // Fonts can change line wrapping. The deadline also bounds a stalled font request.
    if (!deadline && document.fonts?.status === "loading") void document.fonts.ready.then(reveal);
    else reveal();
    return () => { cancelled = true; cancelAnimationFrame(first); cancelAnimationFrame(second); };
  }, [opening, eligible, deadline, visible]);
  return { visible: opening.key === key && visible === opening,
    loading: opening.key === key && visible !== opening && deadline && !available };
}
