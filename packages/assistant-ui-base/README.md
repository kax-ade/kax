# Base UI Transcript Integration

CADRE uses the headless runtime from `@assistant-ui/core` and `@assistant-ui/store`.
This package adapts the React rendering components CADRE uses from
`@assistant-ui/react` 0.15.8 to Base UI's `useRender` composition. It keeps transcript
scrolling, message rendering, attachments, and composer behavior without importing
the upstream Radix controls.

The upstream files retain the MIT license in [LICENSE](./LICENSE). The public
entry point deliberately exports only CADRE's integration surface. The runtime
dependencies are pinned with the rest of the workspace.

To update the rendering integration, unpack the chosen upstream package and run
`node scripts/import-upstream.mjs /path/to/unpacked/package` from this directory.
Update the version guard in that script deliberately, review the imported diff,
and run the client's transcript, composer, scrolling, and browser suites. The
script imports the reachable source files and redirects primitive utilities to
the local Base UI implementation. It preserves the locally owned entry points
and rendering utilities. It also preserves the optional-context store adapter, which uses a
selector-aware external-store subscription, and maps upstream event callbacks to stable callbacks
that may be used by DOM handlers.
