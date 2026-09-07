# Godot scene assets in 3D Asset Studio

The model-file view still lists GLB, glTF and FBX. **Godot 场景** additionally discovers saved Godot scenes in the workspace. Choose a scene, search node names or paths, and select a chest or multiple tree parts. **单独查看** isolates that selection; **场景位置** restores its surroundings. Ctrl/Command-click selects multiple meshes in the preview. Save a named asset group to reuse a selection without restructuring the game scene.

**交给 AI 改进** sends the selected model snapshot, original scene/node paths, source fingerprint and improvement request to the current writable AI session. The host revalidates the snapshot before sending. The request asks the agent to preserve gameplay references and update generation sources where relevant. It does not automatically replace gameplay assets or create a Blender version; that work continues in the AI session with the existing modeling tools.

## Scope and representation

- Local macOS owner workspace with an installed Godot editor, using the existing Godot Play engine discovery. Cache writes require a writable workspace.
- Saved `.tscn` scenes and referenced resources are copied to a private temporary project. Script resources/attachments are removed; project settings, autoloads and editor plugins are not copied. The trusted extractor runs there, never runs the game, and exports visual geometry only. Runtime-only objects must first be saved to a scene.
- MeshInstance3D primitives/imported meshes and MultiMesh instances retain transforms and supported standard materials. Arbitrary shaders are approximated per surface with a visible warning; this is not the Godot renderer. Skinned pose/animation and gameplay behavior are not exported as editable scene logic.
- `.scn` is discoverable but must be saved as `.tscn` before extraction. Unsupported dependencies, embedded scripts, shader includes and selections with no visible geometry produce explicit errors.
- Source node identity is encoded in exported mesh names (`CadreNode_` followed by UTF-8 hex). The renderer decodes it for picking; cache GLBs are not the authoritative source.
- Groups live under `.cadre/scene-assets/groups-*.json`. Source/dependency fingerprints invalidate stale selections. Preview caches are hidden from the model-file listing. Extraction has a single worker, cancellation, subprocess timeouts, resource/file limits and paged node metadata.

## Texture fix

GLB embedded images are loaded through blob/data URLs. The viewer's fetch bridge must let those URLs reach native fetch, and the desktop CSP must allow `blob:` in `connect-src`. Both are required. The renderer now reports failed material images instead of silently accepting white fallback surfaces.

## Source ownership and validation

Renderer source is in `gear-cadre-plugin/3d-previewer`; the adapter UI/helper/contract are mirrored in `gear-cadre-plugin/3d-asset-browser` and `plugins/3d-previewer`. Rust service, bridge registration and Tauri CSP belong to this host repository. The plugin source checkout has no Git remote; host changes are reviewed through the host PR. The vendored renderer patch documents changes beyond the local cadre.5 source baseline.

Native integration: run `cargo test -p cadred scene_assets -- --include-ignored` with `CADRE_SCENE_GODOT_BIN` pointing to Godot. It checks real export, source identity, materials and removal of executable scripts. Browser coverage is in `plugin-scene-assets.spec.ts`; async handoff and deactivation regressions are in `sceneBrowser.test.ts`. Visual checks must also include the actual project's textured monster and garden scene; fixtures alone do not establish parity with game rendering.
