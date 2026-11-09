1. **[P2] Preview values can be written to an unused file.**
   Anchor: `crates/cadred/src/move_films/source.rs`, `Source::freeze`, `dest.join("data/values.json")`.
   With a root-level Web entry that loads `public/data/values.json`, native inspection correctly reads that supported data layout, but preview edits go into `/data/values.json`. The game continues using unchanged values while the film receipt claims the requested preview values were applied.

2. **[P2] Navigation loses control of running native processes.**
   Anchor: `plugins/game-design/film-view.ts`, `open()` and `dispose()`.
   Opening another thing, reloading, or closing the view during capture clears polling and film IDs without cancelling the native job. The browser and worker continue running, the cancel control disappears, and another capture can fail with “Another move is filming” until completion or timeout.

3. **[P2] Native and UI cache eviction disagree.**
   Anchor: `crates/cadred/src/move_films/mod.rs`, the `jobs.len() >= 8` branch; `plugins/game-design/film-view.ts`, `film()`.
   Native code chooses an arbitrary `HashMap` entry as “oldest”; the UI evicts its first inserted move. Once the native cache fills, it can discard a film still displayed by the UI while retaining one the UI discarded. Correction requests for the displayed film then unexpectedly fail as uncached. Refilming also fills the native cache with superseded IDs.

4. **[P2] The disk cache is unbounded across daemon crashes.**
   Anchor: `crates/cadred/src/move_films/mod.rs`, `Manager::new()` and `Job::drop()`.
   Cache removal depends on Rust destructors, while initialization neither removes nor counts existing `move-films` directories. After a crash or forced termination, restarting admits eight additional jobs alongside abandoned frames and potentially frozen builds/profiles. Repeated restarts bypass the advertised cache bound.

5. **[P3] The browser test can mistake initial canvas painting for changing film pixels.**
   Anchor: `packages/client/e2e/plugin-move-films.spec.ts`, the first `canvas.toDataURL()` comparison; `plugins/game-design/film-view.ts`, `render()`/`paint()`.
   The canvas becomes visible before its scheduled animation frame paints it. If the test reads during that interval, its baseline is the blank default canvas; seeking paints an actual image and satisfies the inequality even when every captured frame is identical. The assertion can therefore pass without proving motion was captured.
