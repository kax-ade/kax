# G25 review and validation

Scope: sprite extraction/cleanup/preview/export/editable draft and immutable import into actual game thing declarations, stacked on G22. Existing image generation/model selection/quote/consent is reused. Action-video generation, automatic runtime wiring and seamless-loop synthesis are not provided. No paid requests were made.

## Independent review

Self-review preceded outside review. Claude was given the finished inline artifact but returned `ECONNRESET`; no completed Claude review is claimed. A fresh Codex CLI session then reviewed the inline diff plus caller/store context without filesystem access. A second fresh Codex session reviewed the finished fixes, also inline. As with any inline review, this checks only the supplied material and runs no tests.

First pass triage:

1. **Plugin gitlink pending (P1): confirmed release task.** Commit the plugin implementation first and pin its exact commit before the core commit/PR. A dirty submodule is never the published implementation. Published plugin draft: [#46](https://github.com/Gear-for-games/gear-cadre-plugins/pull/46), exact commit `1d786ad4861e28fd113ca6a855fcdea456a44f41`.
2. **Dimensions checked after decoding (P2): confirmed.** Read at most 512 KiB of PNG/JPEG/WebP headers before constructing the raster decoder; refuse unrecognised/oversized dimensions. Videos request metadata first, validate dimensions/duration before requesting frame data; browser codec and preload behavior remain browser-owned.
3. **Generated candidates cannot retry (P2): confirmed.** Retain their source Blob and use the same extraction control as local grids. Browser regression changes count, re-extracts, fails layout, corrects layout and retries.
4. **Synchronous cleanup cannot cancel (P2): confirmed.** Grid splitting and pixel normalization run in operation-owned inline workers; abort/unmount terminates them. The plugin frame build uses classic IIFE workers because module workers fail origin checks inside the opaque sandbox. A browser regression stalls actual normalization submission, cancels, checks worker termination and refuses stale output before re-extracting.
5. **Old output survives settings/failure (P2): confirmed.** Source layout/count/interval changes and every extraction invalidate raw output. Processed output is additionally gated by exact raw/options identity while workers finish.
6. **Floating rounding exceeds selected size (P3): confirmed.** Clamp output sides to the selected size and preserve two-pixel placement padding. A 100×50 source with size 11 remains 11 pixels wide.

Second pass found **rotated JPEG header/browser dimensions differ (P2): confirmed.** Accept the exact dimensions or their transpose after both encoded sides pass the same limit; test a browser-decoded transpose. No additional findings were returned.

## Evidence

- 96 Node tests pass across Asset Studio and Game Design catalogue, including 27 new sprite cases for exact pixels, source/media budgets, EXIF dimensions, decode abort, Aseprite frames/timing, supervised service IPC, filesystem confinement, CAS/recovery and fake provider generation.
- 31 client host tests pass (Asset Studio bridge and Studio workspace bridge).
- 19 package/build-lock tests pass. The affected Asset Studio and Game Design packages build; standalone packaged service IPC and fake generation route pass.
- Full client TypeScript, changed TypeScript/JavaScript ESLint, Rust formatting and repository Markdown link validation pass.
- Targeted real Rust router access-split unit test passes with the current core source, including read-only targets and writable import classification.
- Four actual Chrome workflows pass against the packaged sandbox frame: local grid exact pixels/import/new editable draft; existing paid-route fake quote/cancel/confirm plus generated retry; real finite MP4 extraction plus stale-source refusal; real worker creation/termination and cancellation. One browser worker uses an isolated Vite port. `preview.png` was visually inspected.
- Eleven deliberate behavior mutations fail and are restored: background flood, ground alignment, floor trim, endpoint removal, editable loop tag, source CAS, read-only import, raster preflight, size clamp, generated retry and worker termination.

The browser/host runs use local focused configs to avoid rebuilding a shared interactive daemon or unrelated package suite; committed specs use normal repository fixtures. Native build reuse required touching source timestamps to invalidate protocol fingerprints from another worktree before the test passed. No full workspace Rust, full TS/Go suite, full GUI suite or interactive native app test is claimed for this change. These paired PRs remain drafts and are not merged.
