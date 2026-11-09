(() => {
  try {
    const tape = window.__cadreInputTape;
    if (!tape) return JSON.stringify({ status: "unavailable", reason: "not-recording" });
    tape.cleanup?.();
    const duration = Math.max(0, Math.min(10000, Math.round(performance.now() - tape.started)));
    const result = { schemaVersion: 1, durationMs: duration, complete: tape.complete !== false, events: tape.events.slice(0, 256) };
    const json = JSON.stringify(result);
    return json.length <= 65536 ? JSON.stringify({ status: "recorded", recording: result }) : JSON.stringify({ status: "unavailable", reason: "recording-too-large" });
  } catch (_) { delete window.__cadreInputTape; return JSON.stringify({ status: "unavailable", reason: "recording-failed" }); }
})()
