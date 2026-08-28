/**
 * One sentence saying why a filter token could not be used.
 *
 * Shared rather than local to the bar because the same sentence has two jobs: it is the chip's
 * tooltip while the query is being typed, and it is the panel's refusal when the query is run. Two
 * copies would drift, and the drift would be invisible - the two are never on screen together.
 */

import type { useT } from "../../i18n/index.js";
import type { UnresolvedToken } from "../../search/query.js";

export function describeTokenProblem(
  entry: UnresolvedToken,
  t: ReturnType<typeof useT>,
): string {
  const value = entry.token.value;
  switch (entry.reason) {
    case "unknown-machine":
      return t("search.tokens.unknownMachine", { value });
    case "unknown-session":
      return t("search.tokens.unknownSession", { value });
    case "bad-date":
      return t("search.tokens.badDate", { value });
    case "bad-author":
      return t("search.tokens.badAuthor", { value });
    case "bad-has":
      return t("search.tokens.badHas", { value });
    case "bad-kind":
      return t("search.tokens.badKind", { value });
  }
}
