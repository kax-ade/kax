# Image evidence stylesheet collection prerequisite

G19 introduces a host image-evidence surface whose static `evidence.css?inline` import reaches
Node through the scenario registry. The actual screenshot generator failed collection with
`ERR_PACKAGE_PATH_NOT_EXPORTED` before a browser case could start. The earlier #1614 inert
fixture-ID prerequisite fixes ordinary browser collection, but screenshots deliberately import
the complete scenario registry and still need this narrow follow-up.

The image factory retains its synchronous cleanup API. It loads browser CSS when mounting an
image evidence surface, shows a preparation status, and constructs the view only once CSS has
loaded and the original profile/workspace authorization remains current. Disposal removes the
pending status and style and prevents late view construction. A load failure has an explicit
retry-by-reopening message. Existing mounted-view revocation still clears pixels and disables
controls.

Implementer self-review checked synchronous disposal and authorization before constructing the
view. A fresh independent Codex CLI session reviewed the complete host, lifecycle tests and
factory API inline, with no filesystem or tool use. It established no reachable production
failure and identified two test gaps: disposal after mounting, and actual profile scope changes
plus mounted revocation. Both were confirmed and covered; none were silently discarded.

Validation: seven lifecycle cases pass (successful load, load failure, disposal before and after
mounting, write revocation during loading, profile change during loading and after mounting).
Client TypeScript passes. The actual screenshot generator changes from collection failure to
one passing `captures buddy-game-export` case, and the resulting PNG was visually inspected.
The real browser file-image evidence scenario also passes after this fix (one focused case).
