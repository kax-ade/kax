# G29 Godot fonts before import

This follow-up stacks on static slim export's reviewed Fontations subsetter and the
existing upload build-copy workflow. The source planner is an independent follow-up. It follows Gear Zero desktop
`39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`'s prepack optimization. It never edits a PCK.

The upload path already copies its frozen merged source to a disposable `build-work`.
Only that copy is eligible, after build configuration validation and before the first Godot
import. Source-upload manifests and the original project keep their exact font bytes. A
shared native OpenType helper retains selected glyph IDs, layout closure and permissions.

Inventory packed source without following links, skip hidden and `.gdignore` directories,
and bound file count, text bytes, font bytes and aggregate font work. Read all supported game
text and Unicode escapes, including surrogate pairs and case variants, then add the same
baseline ranges as slim export. Dynamic/input/network/page text, unreadable or uncertain
text, BBCode controls, binary GLB scenes/translations, or unrecognized code/translation formats retain whole
fonts. Executable GDScript retains whole fonts. Only a narrow literal declaration grammar can
pass; functions, property/index/operator expressions and unrecognized native bases cannot.
Bundled starter helpers receive no exemption. Shaders, UID/autoload references and unknown
serialized native classes are opaque. Referenced resources must appear in the admitted
inventory, and serialized headers are parsed without treating quoted brackets as delimiters. Small, unsupported, permission-restricted or
nonshrinking fonts remain unchanged. CFF/CFF2 tables are unsupported by Skera 0.9;
retain the complete font rather than emitting cmap entries without outlines. Supported
TrueType outlines have separate actual-path and official import/metrics tests.

Publish the actual per-font before/after bytes and fallback reasons in the existing build
log. Repeated builds always start from a new unoptimized copy. File replacement must stay
inside that operation-owned copy; cancellation checks occur between bounded font jobs.

Validation includes a real CJK font with its OFL license; requested CJK/escaped/case glyph
coverage, glyph outlines/layout and baseline ranges; excluded text; external/dynamic/binary
fallback; source-copy immutability; and fake-Godot observation proving optimization preceded
import. A real official Godot export/render check is recorded separately when available.
