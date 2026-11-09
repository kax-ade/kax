# Retained FBX output: case-alias integrity correction

Recorded 2026-11-09. Root self-review identified a case-sensitive retained-path
matcher in `verifyImportedModelBytes` in
[threeDPreviewerBridge.ts](../../../packages/client/src/plugins/threeDPreviewerBridge.ts).
On a filesystem resolving case spellings to the same file, a request such as
`Assets/Imported/Models/<UPPERCASE-HASH>.GLB` could read changed retained bytes
while skipping the lowercase-only integrity matcher.

## Fix and reproduction

The correction makes only the retained-path regex case-insensitive and compares
the captured hash in lowercase with the lowercase SHA-256 digest. The existing
workspace fence is unchanged. This matching is deliberately conservative on
case-sensitive filesystems too.

Six regressions in
[threeDPreviewerBridge.test.ts](../../../packages/client/src/plugins/threeDPreviewerBridge.test.ts)
dispatch actual `pbr.read` messages through `PluginBridgeSession.handle`. Their
filesystem double resolves case-insensitive stat/read lookups while preserving
the requested spelling through the bridge and root fence. Each case first reads
matching bytes successfully, replaces the same canonical fixture's bytes, then
requires an error after the second actual read.

| Case | Requested spelling |
| --- | --- |
| Directory case | `Assets/Imported/Models/<hash>.glb` |
| Hash case | `assets/imported/models/<UPPERCASE-HASH>.glb` |
| Extension case | `assets/imported/models/<hash>.GLB` |
| Combined case | `ASSETS/IMPORTED/MODELS/<UPPERCASE-HASH>.GLB` |
| Leading slash and case | `/Assets/Imported/Models/<UPPERCASE-HASH>.GLB` |
| Backslashes and case | `Assets\Imported\Models\<UPPERCASE-HASH>.GLB` |

Before the source correction, all six selected cases failed because the changed
bytes produced a result instead of an error (six failures, 36 unselected tests).
Afterward the complete bridge file passed **42/42**, including the existing
lowercase slash/dot-normalization and outside-workspace refusal cases. Direct
ESLint on the two changed TypeScript files exited zero.

The successful command was:

```sh
CADRE_TEST_BINARY=/tmp/cadre-fbx-tests-cli CADRE_PLUGIN_PACKAGES=reuse \
  pnpm --filter @cadre/client exec vitest run src/plugins/threeDPreviewerBridge.test.ts \
  --poolOptions.forks.maxForks=1 --poolOptions.forks.minForks=1
```

The red command used the same environment and fork limits, adding
`-t 'case-insensitive filesystem'`. Both focused runs reused the provided native
binary and existing plugin packages; this subtask performed no native build.

An earlier invocation used `pnpm ... test -- ...`; the literal `--` reached
Vitest and unintentionally started a broad suite without applying the intended
file/fork options. Only that invocation's owned process subtree was stopped.
This was a command setup failure, not a product diagnosis or a completed suite
result. The commands above corrected it.

## Independent review and limits

The implementer self-reviewed, then a fresh Codex session at low effort reviewed
the inline correction, test dispatch and unchanged fence helpers. This used the
same-harness fallback because Claude was unavailable earlier in the session.
The reviewer ran no tools or tests and inspected no files beyond the supplied
text. It returned: “No defects visible within the stated case-alias scope.”
There were no findings requiring a code change or rejection.

This evidence covers the listed ASCII case spellings and the existing tested
slash/dot normalization. The case-insensitive filesystem double is not an end-to-end native
macOS/Windows bridge test. Root separately checked the host macOS temporary volume:
the combined-case spelling resolved to the same inode, and reading that alias after
replacing canonical bytes returned the replacement. This confirms the local native
lookup premise only; it does not exercise the daemon or validate Windows. The fixture exercises bridge byte custody,
not a rendered GLB round trip. Windows short names, trailing-dot semantics and
other native aliases are outside this correction; exhaustive alias coverage is
not claimed. Full client/product rebuild and final browser validation remain
parent-owned. The broader [implementation review](./review.md) and
[scanner review](./preflight-review.md) retain their separate scope.

Final source and task-local evidence SHA-256 values follow. The /tmp logs are
not committed artifacts and may disappear.

```text
0483094109dac31987453bedcc444e4104d83387d2a11b14ae6ca678dd79ddf4  packages/client/src/plugins/threeDPreviewerBridge.ts
6e19af16ee238d219754f9e12fba47a2bb1b8d90462f5d0ecd7660beb7687fae  packages/client/src/plugins/threeDPreviewerBridge.test.ts
98ed82ea3e1487b8fdedfa642d700206335d33bf624172b50d0ef3b5ec8c7ddf  /tmp/cadre-fbx-case-alias-red.log
75c2e4ea41841519770639b64d06687aba322782de377aaebc8466092a63c929  /tmp/cadre-fbx-case-alias-green.log
2e4d08507eefd880a057f68b8f848016bc3076ea23df731ece18a5d7b2e7cdee  /tmp/cadre-fbx-case-alias-review.log
```
