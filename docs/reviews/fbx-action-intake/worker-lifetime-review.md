# FBX classic-worker URL lifetime correction

Recorded 2026-11-09. This records the worker correction's focused evidence;
final production builds, full client tests and actual built-CSP browser results
are parent-owned and pending at this checkpoint.

## Diagnosis and causal evidence

The original converter imported `fbx-converter.worker.mjs?worker&inline`.
Vite 5.4.21's generated classic inline-worker wrapper revokes the constructed
Blob URL synchronously in its `finally` block. The affected production bundle's
actual worker is large and runs inside the opaque plugin iframe.

The initial actual built-CSP browser run passed Chromium **3/3** and failed
WebKit **3/3**, reporting `WebKitBlobResource error 1`. A small standalone
opaque-frame worker probe then passed both immediate and deferred revocation
in both engines. That probe did **not** reproduce the product failure and is
not evidence that the original product worker was safe, nor evidence of a
universal WebKit rule about Blob revocation.

Root then isolated the actual built application, CSP and embedded-FBX fixture:

- Original wrapper: the WebKit 1920 case failed, with a Blob request error and
  `worker.onerror` ("The isolated FBX conversion worker failed"), before a page
  Worker event appeared. Log: `/tmp/cadre-fbx-worker-diagnostic.log`.
- A diagnostic-only URL lease held only constructed-worker URLs until their
  termination. The same actual built application, CSP and input passed **1/1**
  in **3.4s**, emitting a page Worker event followed by worker closure. Log:
  `/tmp/cadre-fbx-worker-held-url-diagnostic.log`. Diagnostic source was saved
  by root as `/tmp/cadre-fbx-held-url-diagnostic.spec.ts.txt`.

This actual-built intervention is the causal evidence for correcting URL
lifetime. The small standalone probes are separate, non-reproducing evidence
(`/tmp/cadre-fbx-webkit-worker-lifetime-repro.log`). No diagnostic global URL
patch or change to Vite's installed source is part of the product fix.

## Implementation

[fbx-converter.ts](../../../plugins/3d-previewer/fbx-converter.ts) imports base64
source through `?cadre-worker-source`, creates its own Blob URL and constructs an
explicit classic Worker. It retains the URL throughout startup and conversion.
One idempotent settlement path clears the existing ten-second timeout, removes
the abort listener, terminates the worker and revokes the URL. It covers success,
failed or malformed replies (including null), worker and message errors, abort,
timeout, constructor failure, URL creation failure and transfer failure. The
source and sibling-byte transferable protocol is preserved.

[plugin-fbx-worker.ts](../../../packages/client/plugin-fbx-worker.ts) uses Vite's
public build API with `configFile:false`, `publicDir:false`, `write:false`, an
IIFE library output and inlined dynamic imports. It refuses anything except one
output bundle containing exactly one chunk with no imports, dynamic imports or
referenced files. The custom source query accepts only the configured worker;
its entry is canonicalized with `realpathSync` so macOS `/var` and `/private/var`
do not disagree. [vite.plugin.config.ts](../../../packages/client/vite.plugin.config.ts)
installs that plugin and [fbx-worker.d.ts](../../../packages/client/src/plugins/fbx-worker.d.ts)
declares the source string import. The correction adds no data-URL, network or
main-thread conversion fallback and does not relax the CSP.

## Focused verification and falsification

[fbxConverter.test.ts](../../../packages/client/src/plugins/fbxConverter.test.ts)
has fourteen lifecycle cases, including a worker double that consumes the Blob
URL in a later microtask. It checks URL retention through startup, exact classic
options and transfer bytes, cleanup on terminal paths and idempotent late events.
[fbxWorkerSource.test.ts](../../../packages/client/src/plugins/fbxWorkerSource.test.ts)
has four public-build and output-contract cases. Tiny temporary builds execute
the bundled classic source, exercise the real custom query through an outer
build and reject another entry or non-self-contained outputs. They emit no
product build or persistent distribution files.

The final focused run passed **18/18**:

```sh
CADRE_TEST_BINARY=/tmp/cadre-fbx-tests-cli CADRE_PLUGIN_PACKAGES=reuse \
  pnpm --filter @cadre/client exec vitest run \
  src/plugins/fbxConverter.test.ts src/plugins/fbxWorkerSource.test.ts \
  --poolOptions.forks.maxForks=1 --poolOptions.forks.minForks=1
```

A deliberate mutant added immediate `URL.revokeObjectURL(url)` after the Worker
constructor. The deferred-startup regression failed (exit 1), demonstrating the
test detects the lifetime error. The source was restored in `finally`; the final
18/18 run above followed restoration. The failing mutant run also reports a
worker-error rejection after its intended retention assertion fails; that is
confined to the mutant log, not the restored green run.

Direct ESLint on the six source/config/test files exited zero. A strict targeted
TypeScript check covering the helper, converter, import declaration and both test
files exited zero. No full product build, broad suite, native test or browser run
was performed by this worker subtask; those are queued with root.

## Independent review and triage

After self-review, a fresh Codex session reviewed all six concrete artifacts
inline, plus the causal evidence and scope constraints. This is the repository's
same-harness fallback because Claude was unavailable earlier in the session.
The reviewer ran no commands or tests and read no files beyond the supplied
text. Its complete prompt, output and CLI transcript are preserved in
[worker-lifetime-review.txt](./worker-lifetime-review.txt).

The reviewer reported **no defects visible**. There were no defect findings to
accept or reject and no post-review code changes. Its stated limitation is
confirmed: the worker receiver source was not supplied, so actual bundled-worker
self-containment and end-to-end protocol compatibility require root's final
product/browser validation. The review does not establish those results.

The final reviewer response was:

> No defects visible in the supplied artifacts.
>
> The build uses Vite’s public API and rejects extra outputs, imports, and
> referenced files. The converter retains its Blob URL until settlement and
> cleans up on success, malformed replies, worker errors, abort, timeout,
> constructor failure, and transfer failure. The outgoing message and transfer
> list preserve the supplied protocol.
>
> Tests meaningfully cover deferred startup, cleanup, transfer identity/content,
> and public build integration; the reported early-revocation mutant failure
> strengthens the regression coverage.
>
> Inline-only review: no tools run. The worker receiver source was not supplied,
> so end-to-end protocol compatibility and actual built-worker self-containment
> remain dependent on the parent’s validation.

Source and task-local evidence identities at this checkpoint follow. `/tmp` logs
are transient; the review transcript above is the permanent checked-in copy.

```text
f8336065fa598c20337c0a3ddb14a23c392a3e23354b13db4b0d3be74fb6c537  plugins/3d-previewer/fbx-converter.ts
00188c9d29f91373b9b5f708633c95a44822241c3f9319ef126b640d2bf7da3f  packages/client/plugin-fbx-worker.ts
7538339cccd699a729c5c49a3155d9fc94947f9a021761ddae6202d7417bc866  packages/client/vite.plugin.config.ts
d1a41309478c5ef4811fa04721dc66299a3f2b29eedd198c96d8a1a435877936  packages/client/src/plugins/fbx-worker.d.ts
07475c7ab1eb9b84005302db33e990a9608d255f2a0d2d33ff52ed3a9bb84507  packages/client/src/plugins/fbxConverter.test.ts
9dea69216c498abec0ff0fbb7f7c44e454cbfc6a1853cb082c879a94c48bab2e  packages/client/src/plugins/fbxWorkerSource.test.ts
ddedeb48750f91f251c0ba37682be9da8312a8767410fc7e1d981beb758ad857  /tmp/cadre-fbx-worker-diagnostic.log
a253a1ac7195e0e0b370e1dbe41a4a2dc9f79dcf8f23e88783d01dd6eefb481e  /tmp/cadre-fbx-worker-held-url-diagnostic.log
739ae770cfb3ffd48a3fca33ff613f65ba35499aa7ed59779cc6eed07e2208b0  /tmp/cadre-fbx-webkit-worker-lifetime-repro.log
2a1ba51c2bb08ba77ee5d2b83b999220b0af64ec0c35fd02c81c56aa5c8110b4  /tmp/cadre-fbx-worker-unit-final.log
cd309195cdaffb747d484658c8ae58e7229c673772cd91cd8b63c923d8a2628d  /tmp/cadre-fbx-worker-early-revoke-red.log
43be44864b8e0a531c118fc5e19956fd0af98adb4aecf62d53852eae5c0c5330  docs/reviews/fbx-action-intake/worker-lifetime-review.txt
```

## Parent built-artifact follow-through

After the focused source/review checkpoint, the final production build passed,
and the actual built application under the unchanged shipped CSP passed all
**six cases: Chromium 3/3 and WebKit 3/3** (24.6 seconds). The permanent
[validation record](./validation.md) carries full-suite evidence and inspected
built-WebKit screenshots. This is browser evidence, not packaged Tauri proof.
