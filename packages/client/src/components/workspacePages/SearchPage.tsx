/**
 * Global search, on a page.
 *
 * A thin wrapper on purpose: `SearchPanel` owns the query, the fan-out and the answer, and the page
 * owes it only a full-height box to fill. What is worth having a file for is the intent mailbox.
 *
 * # Why the mailbox is collected here and not in the panel
 *
 * `search/intent.ts` exists because a request to search can arrive on either side of this
 * component's mount: `Ctrl+Shift+F` opens the page *and* publishes an intent in the same handler,
 * and a second press arrives at a page that is already up and does not remount. So both halves are
 * needed - `takeSearchIntent()` for the intent that was published before the effect ran, and
 * `onSearchIntent` for the ones that come after.
 *
 * The panel already does exactly that and keeps doing it, which is why this file adds nothing on
 * top: duplicating the collection here would consume the pending intent before the panel could see
 * it, and the chord would land a caret in a box that never received the query.
 */

import { SearchPanel, type SearchOpener } from "../GlobalSearch/SearchPanel.js";

export function SearchPage({ opener }: { opener?: SearchOpener } = {}) {
  return (
    <div className="h-full w-full">
      <SearchPanel {...(opener === undefined ? {} : { opener })} />
    </div>
  );
}
