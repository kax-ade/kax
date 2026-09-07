# Godot scene assets in 3D Asset Studio

The model-file view still lists GLB, glTF and FBX. **Godot 场景** additionally discovers saved Godot scenes in the workspace. Choose a game scene and browse categorized thumbnail cards for whole assets. Saved groups take precedence over named scene objects; anonymous leftovers remain in 未整理 and 全部节点（高级）. Search includes each asset’s constituent node names and paths. **单独查看** isolates that selection; **回到场景位置** restores its surroundings. Ctrl/Command-click selects multiple meshes in the preview. Save a named asset group to reuse a selection without restructuring the game scene.

**交给 AI 改进** sends the selected model snapshot, original scene/node paths, source fingerprint and improvement request to the current writable AI session. The host revalidates the snapshot before sending. The request asks the agent to preserve gameplay references and update generation sources where relevant. It does not automatically replace gameplay assets or create a Blender version; that work continues in the AI session with the existing modeling tools.

## Scope and representation

- Local macOS owner workspace with an installed Godot editor, using the existing Godot Play engine discovery. Cache writes require a writable workspace.
- Saved `.tscn` scenes and referenced resources are copied to a private temporary project. Script resources/attachments are removed; project settings, autoloads and editor plugins are not copied. The trusted extractor runs there, never runs the game, and exports visual geometry only. Runtime-only objects must first be saved to a scene.
- MeshInstance3D primitives/imported meshes and MultiMesh instances retain transforms and supported standard materials. Arbitrary shaders are approximated per surface with a visible warning; this is not the Godot renderer. Skinned pose/animation and gameplay behavior are not exported as editable scene logic.
- `.scn` is discoverable but must be saved as `.tscn` before extraction. Unsupported dependencies, embedded scripts, shader includes and selections with no visible geometry produce explicit errors.
- Source node identity is encoded in exported mesh names (`CadreNode_` followed by UTF-8 hex). The renderer decodes it for picking; cache GLBs are not the authoritative source.
- Groups live under `.cadre/scene-assets/groups-*.json`. Optional `category` values are `vegetation`, `props`, `architecture`, `terrain`, and `unorganized`; legacy records remain valid. A source scene supports 100 groups and 24 KiB of group JSON. Updating an existing group remains possible at the count limit, and an older caller omitting category preserves its saved category. Source/dependency fingerprints invalidate stale selections. Preview caches are hidden from the model-file listing. Extraction has a single worker, cancellation, subprocess timeouts, resource/file limits and paged node metadata.

## Texture fix

GLB embedded images are loaded through blob/data URLs. The viewer's fetch bridge must let those URLs reach native fetch, and the desktop CSP must allow `blob:` in `connect-src`. Both are required. The renderer now reports failed material images instead of silently accepting white fallback surfaces.

## Source ownership and validation

Renderer source is in `gear-cadre-plugin/3d-previewer`; the adapter UI/helper/contract are mirrored in `gear-cadre-plugin/3d-asset-browser` and `plugins/3d-previewer`. Rust service, bridge registration and Tauri CSP belong to this host repository. The plugin source checkout has no Git remote; host changes are reviewed through the host PR. The vendored renderer patch documents changes beyond the local cadre.5 source baseline.

Native integration: run `cargo test -p cadred scene_assets -- --include-ignored` with `CADRE_SCENE_GODOT_BIN` pointing to Godot. It checks real export, source identity, materials and removal of executable scripts. Browser coverage is in `plugin-scene-assets.spec.ts`; async handoff and deactivation regressions are in `sceneBrowser.test.ts`. Visual checks must also include the actual project's textured monster and garden scene; fixtures alone do not establish parity with game rendering.

## Thumbnail library

Cards isolate their complete node set; Ctrl/Command/Shift-click adds or removes a card. Asset details contain source paths, part selection and group editing; improvement instructions appear only after selection. Stale or missing-node groups are visibly marked and cannot be selected as a valid asset. The advanced node view remains available for regrouping.

The renderer exposes `_pbrThumbnail(paths)` for saved-scene geometry. It uses one lazily allocated detached WebGL renderer, independent camera and cloned materials, and shares loaded geometry/textures. Visible cards are queued one at a time; the frame holds a 128-image cache keyed by scene identity, fingerprint and sorted paths. No per-card Godot process, additional model download, or on-screen camera/material mutation is required. Switching scenes or closing the frame cancels queued cards and disposes renderer resources. Failed images have a retry action.

`scene.remember` is a host-only UI preference, scoped to the machine and workspace. `scene.capabilities` returns the optional remembered scene. The catalog separates history/evidence/fixtures from game scenes and defaults to the project main scene, never a filename suffix match for garden.

`plugins/3d-previewer/scripts/organize-garden.py` is an explicitly project-specific curation check for the current Verdant garden: it verifies the generator’s six-part tree formulas against saved positions, checks all 40 trees / 80 canopies, and emits 71 Chinese-named groups. Apply those definitions through `scene.group.save` with the current fingerprint; never rewrite the game scene. Shared branches and foliage batches remain named batch assets. Unverified anonymous geometry stays unorganized.
