# P2P spike (throwaway)

Localhost-only feasibility comparison for the Phase 4 data path.
See docs/superpowers/specs/2026-06-10-p2p-spike-design.md.

## Run (Tracks A/B)
1. `npm install`            # in this dir
2. `npm run signaling`      # terminal 1 — ws://127.0.0.1:9999
3. Track A: `npm run node-peer`   (terminal 2)
   Track B: `cd rust-peer && cargo run`  (terminal 2)
4. Open client.html in Chrome (terminal 3 / file:// or `npx serve .`)
5. Watch both terminals + the browser console for the round-trip.

## Track C
See mycelium-notes.md.
