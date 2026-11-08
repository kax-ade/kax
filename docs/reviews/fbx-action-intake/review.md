# FBX intake design review

Design only; no runtime implementation or passing converter tests yet.

The author reviewed first and fixed four concrete design omissions: sidecar
textures now have exact version custody through import; worker texture loading
has an explicit ImageBitmap/OffscreenCanvas path instead of DOM assumptions;
compressed decoder pushes are bounded before output callbacks; the service
independently validates output image budgets. The aggregate source/sidecar
snapshot also fits the existing4MiB transfer budget.

Claude was unavailable in earlier design/code review attempts in this session
(45s timeouts). The first fresh default-effort Codex design attempt also timed
out after120s without findings. Following repository guidance, a fresh inline
Codex retry at low effort reviewed the corrected design and returned `[]`.
No finding was rejected or silently dropped. The reviewer saw only the pasted
design; it ran no tests and checked no callers, library APIs or fixture bytes.
The full task-local transcripts preserve both attempts. Returned result:
[design review](./design-review.txt).

Required next work is independently written implementation, meaningful
falsified regressions, real conversion/browser evidence and required suites.
The procedural FBX fixture, loader/exporter compatibility and streaming
inflater/worker behavior still need direct verification before any claim that
the proposed design works.
