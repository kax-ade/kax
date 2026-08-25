import { RelayOrgError } from "../../relay/org.js";

/**
 * What to *say* about a refused project write.
 *
 * A sibling of `workspace/errors.ts` rather than a call into it, and the difference is not cosmetic:
 * that one recovers the status by matching `\((\d{3})\)$` on the message, which only works while the
 * message *ends* with the status -- and `RelayOrgError` appends the relay's own sentence after it
 * whenever there is one (`rename project failed (401): unauthorized`). So the regex misses exactly
 * the refusals this route produces. Reading {@link RelayOrgError.status} is the same fact without the
 * parsing, and it is why this is a new function instead of a second caller of that one.
 *
 * The 401 wording carries the weight. `requireProjectManager` answers the *same* 401 for "you may not
 * manage this project" and for "there is no such project", deliberately, so that the route is not an
 * oracle for which project ids exist (`services/api/internal/server/org_writes.go`). The sentence
 * must therefore be about permission and never about existence: telling a reader the project is gone
 * when they are simply not a manager sends them looking for a deletion that never happened, and
 * saying the opposite would leak the fact the concealment protects.
 */
export function describeProjectWriteError(err: unknown): string {
  const status = err instanceof RelayOrgError
    ? err.status
    // The fallback for anything that did not come from `jsonRequest` -- a test double, or an older
    // caller throwing a bare `Error` whose message still ends in the status.
    : Number(/\((\d{3})\)/.exec(err instanceof Error ? err.message : String(err))?.[1]);
  switch (status) {
    case 401:
    case 403:
      return "You may not rename this project.";
    // `min(1)` on the name is the only 400 this route has, and the control cannot produce one: it
    // refuses to submit an empty or whitespace-only name. So this is the relay disagreeing with the
    // client rather than the user mistyping, and the sentence says what to try.
    case 400:
      return "The relay refused that name. Try a different one.";
    default:
      return err instanceof Error ? err.message : String(err);
  }
}
