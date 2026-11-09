import { z } from "zod";

/**
 * zod, configured for the client. Import `z` from here, never from `"zod"` (`eslint.config.mjs`
 * refuses the second).
 *
 * `jitless` for the same reason as `@cadre/protocol`'s `src/zod.ts`, which says it in full: zod 4
 * probes `new Function("")` when it builds a `z.object`, and the shipped CSP reports the probe as a
 * `script-src` violation even though zod catches the refusal. The setting is global to the one zod
 * the bundle carries, so whichever of the two modules is evaluated first covers both.
 */
z.config({ jitless: true });

export { z };
