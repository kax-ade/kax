// The recording is inserted only after Rust validates every field. Dispatch
// synthetic events in order; they remain untrusted and are never scored.
(() => {
  try {
    // eslint-disable-next-line no-undef -- native replay injects this validated recording marker.
    const recording = __CADRE_RECORDING__;
    const target = () => document.activeElement || document.body || document;
    let delivered = 0;
    for (const item of recording.events) {
      if (item.kind === "key") {
        target().dispatchEvent(new KeyboardEvent(item.pressed ? "keydown" : "keyup", { key: item.key, bubbles: true, cancelable: true }));
      } else {
        const event = new PointerEvent(item.phase === "down" ? "pointerdown" : item.phase === "up" ? "pointerup" : "pointermove", {
          clientX: item.x * innerWidth, clientY: item.y * innerHeight, button: item.button, bubbles: true, cancelable: true,
        });
        const hit = document.elementFromPoint(event.clientX, event.clientY) || target();
        hit.dispatchEvent(event);
      }
      delivered++;
    }
    return JSON.stringify({ status: "replayed", delivered, durationMs: recording.durationMs, timed: false, trusted: false });
  } catch (_) { return JSON.stringify({ status: "failed", delivered: 0, trusted: false }); }
})()
