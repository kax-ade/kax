# G29 immutable slim export

Stacked exactly on core `973c063fdb34ba1335fe4501927d4f09933de385` and plugin
`83d91fff87dec80ecf6af748a9e6a7eda56be049`. Reference: Gear Zero desktop
`39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`, `src/substrate/export-slim.ts`,
`glb-pictures.ts`, `godot-fonts.ts`, `game-export.ts`, and the distinct source-upload
planner in `src/main/core/gear-zero/source.ts`.

The existing static-output export remains the default. An explicit slim choice first captures
the same pinned/no-follow, bounded, immutable ZIP as before. All analysis and transformations
read that captured ZIP, never reopen project paths, and write a second private temporary ZIP.
The final review identifies removed files, transformations with before/after bytes, retained
fallbacks, captured bytes, final raw bytes, ZIP bytes and the digest of the actual downloadable
ZIP. Revocation, ownership, expiry, cancellation and chunk/digest/save authorization remain in
the native export and host paths. The project remains unchanged.

Media reachability follows Gear Zero's conservative global name/suffix scan, not a claim of
complete JavaScript execution analysis. Text names retain paths including decoded URL escapes,
spaces and relative suffixes. Dynamic names retain their extension in a named folder, otherwise
everywhere. Folder enumeration, opaque Godot packs, unsupported/oversized text or uncertain
dynamic loading retain media. The asset catalogue is not evidence of use. Nonmedia runtime
files stay. Existing filename exclusions still apply and are reported; held-back directories
are not recursively inspected. A report warning explains those limits before saving.

Only common GLB 2 containers with one internal binary buffer and disjoint views are rewritten.
Meshopt and unknown extension layouts, shared/nonimage views, invalid lengths and unsupported
image types preserve the original. JPEG/PNG pictures over 2048 pixels are decoded with explicit
dimension/allocation limits, a 384 MiB estimated resize workspace and a shared
64-million-pixel work budget. They are resized without upscaling in their format, and used only if smaller.
Bounded GLB JSON and OBJ/MTL/DAE/SVG metadata retain external dependencies; opaque
FBX/Blend files retain media. Geometry bytes, image MIME types, view metadata and four-byte alignment are preserved. The final
container must also be smaller. No external image URI is read.

Standalone TTF/OTF optimization uses native Fontations Skera with layout/glyph closure, retaining
the source's ASCII/Latin/punctuation/kana/full-width/private-use ranges and all local text's
characters, escapes and letter cases. Dynamic or outside text retains the complete font.
Unsupported fonts, permissions, codec failures and nonshrinking output retain original bytes
with a review reason. WOFF/WOFF2 and opaque PCK contents are unchanged. This static stage cannot
implement Gear Zero's prepack Godot subsetting; a separate disposable-build-copy followup is
required, as is the source/reference planner. No server compression or physical-phone proof is
inferred from ZIP sizes.

Tests must demonstrate absent-reference pruning, dynamic/opaque fallback, unchanged source and
immutable result, actual GLB pixel reduction with exact geometry preservation, real font glyph
preservation/removal and dynamic fallback, unsupported containers, honest UI totals/reasons,
option changes invalidating reviews and the built frame/host flow. No public or paid calls.
