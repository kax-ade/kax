import { z } from "zod";

/**
 * zod, configured once for every schema in this package. Import `z` from here, never from `"zod"`
 * (`eslint.config.mjs` refuses the second).
 *
 * **`jitless`, because the client's CSP forbids `eval`.** zod 4 compiles a fast path for each
 * `z.object` with `new Function`, and decides whether it may when the object is *constructed* —
 * by trying `new Function("")` and catching the refusal. The catch keeps parsing working, but the
 * webview still reports a `script-src` violation for the attempt, on every page that loads the
 * protocol (`packages/client/e2e/csp.spec.ts`). With `jitless` set zod never makes the attempt.
 *
 * It has to be set before the first schema is built, which is at module load, and that is what
 * this module is for: every schema module imports it, so it is evaluated before any of them.
 */
z.config({ jitless: true });

export { z };
