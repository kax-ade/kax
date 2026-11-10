// Capture only trusted keyboard/pointer input. The native host validates and
// bounds the resulting tape before returning it to the plugin frame.
(() => {
  try {
    if (window.__cadreInputTape) return JSON.stringify({ started: false, reason: "already-recording" });
    const started = performance.now();
    const events = [];
    const keySet = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Escape", "Space"]);
    const allowedKey = key => typeof key === "string" && (keySet.has(key) || /^[A-Za-z0-9]$/.test(key));
    const remember = event => {
      if (!event.isTrusted) return;
      const at = Math.max(0, Math.round(performance.now() - started));
      if (at > 10000 || events.length >= 256) { if (window.__cadreInputTape) window.__cadreInputTape.complete = false; return; }
      let item;
      const key = event.code === "Space" ? "Space" : event.key;
      if ((event.type === "keydown" || event.type === "keyup") && allowedKey(key)) {
        item = { kind: "key", atMs: at, key, pressed: event.type === "keydown" };
      } else if (["pointerdown", "pointerup", "pointermove"].includes(event.type)
        && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
        && innerWidth > 0 && innerHeight > 0) {
        item = { kind: "pointer", atMs: at, phase: event.type.slice(7) === "down" ? "down" : event.type.slice(7) === "up" ? "up" : "move",
          x: Math.max(0, Math.min(1, event.clientX / innerWidth)), y: Math.max(0, Math.min(1, event.clientY / innerHeight)), button: event.button >= 0 && event.button <= 2 ? event.button : 0 };
      }
      if (item) events.push(item);
    };
    const types = ["keydown", "keyup", "pointerdown", "pointerup", "pointermove"];
    const tape = { started, events, types, remember, complete: true, timer: undefined, cleanup: undefined };
    const cleanup = () => {
      for (const type of types) removeEventListener(type, remember, { capture: true });
      removeEventListener("visibilitychange", cleanup);
      if (tape.timer !== undefined) clearTimeout(tape.timer);
      if (window.__cadreInputTape === tape) delete window.__cadreInputTape;
    };
    tape.cleanup = cleanup;
    window.__cadreInputTape = tape;
    for (const type of types) addEventListener(type, remember, { capture: true, passive: true });
    addEventListener("visibilitychange", cleanup);
    tape.timer = setTimeout(() => { tape.complete = false; }, 10000);
    return JSON.stringify({ started: true, schemaVersion: 1, maxEvents: 256, maxDurationMs: 10000 });
  } catch (_) { return JSON.stringify({ started: false, reason: "recording-failed" }); }
})()
