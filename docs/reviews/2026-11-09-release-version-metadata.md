# Release version metadata corrections — 2026-11-09

The Gear Zero parity stack contained changed plugins whose manifest versions
were unchanged, and distinct sibling artifacts used the same plugin id/version.
The corrections reserve distinct versions among these associated PR source
artifacts and
propagate corrected prerequisite metadata through every affected descendant.

Each plugin correction preserves its original reviewed head as its first parent.
A corrected prerequisite is an additional parent where required; the existing
integration histories remain ancestors. The paired core correction follows the
same rule and pins the exact corrected plugin head. Existing ready/draft states
are preserved; no merge or auto-merge is performed by this correction batch.

Local verification for all 24 affected plugin heads passed the repository's
version checker against the exact corrected base, with merge-base equality
asserted. Every original source blob and mode was compared with its successor:
only top-level version fields in manifest.json/package.json changed. Package
versions are aligned when that package's release version changes; unrelated
historical private-package versions are outside this correction. Core changes
are restricted to the plugin gitlink and this evidence file. Runtime proof
continues to refer to each original reviewed source tree; metadata validation
and package builds do not constitute new native/browser runtime certification.

Fingerprints include a package's source tree and shared directories used by its
source imports/dependencies, with its own top-level version fields normalized.
Distinct fingerprints within the audited associated PRs receive distinct release
slots. Registry availability was not queried; this is not a claim that those
slots are unused globally. No plugin-registry publication is performed. Tests and documentation
are conservatively included; no source bytes are silently discarded as irrelevant.
G17 reserves Game Preview 0.1.6 and G27 reserves 3D Previewer 0.1.8.

The full allocation matrix follows. Entries labelled inherited only carry the
corrected prerequisite version; plugin #59 preserves corrected #58 ancestry with
an identical tree. Independent review and final publication/package-build receipts
are reported in each affected PR; original runtime checks retain their scope.

# Proposed release metadata correction batch

|Plugin PR|Core PR(s)|Base plugin PR|Version corrections (inherited in parentheses)|Ready/draft|
|---|---|---|---|---|
|#36|#1602|35|game-library 0.1.0→0.1.1|ready|
|#39|#1606|36|3d-previewer 0.1.2→0.1.3, asset-studio 0.5.3→0.5.4, game-library 0.1.0→0.1.1 (inherited)|draft|
|#40|#1608,#1634|37|game-preview 0.1.0→0.1.1|draft|
|#41|#1609,#1623|37|3d-previewer 0.1.2→0.1.4, game-preview 0.1.0→0.1.2|draft|
|#44|#1613,#1614|41|3d-previewer 0.1.2→0.1.4 (inherited), game-preview 0.1.0→0.1.3|draft|
|#46|#1616|39|3d-previewer 0.1.2→0.1.3 (inherited), asset-studio 0.5.4→0.5.5, game-library 0.1.0→0.1.1 (inherited)|draft|
|#47|#1618|46|3d-previewer 0.1.2→0.1.3 (inherited), asset-studio 0.5.4→0.5.5 (inherited), game-library 0.1.0→0.1.1 (inherited)|draft|
|#48|#1621|39|3d-previewer 0.1.2→0.1.3 (inherited), asset-studio 0.5.3→0.5.6, game-library 0.1.0→0.1.1 (inherited)|draft|
|#49|#1620|39|3d-previewer 0.1.3→0.1.5, asset-studio 0.5.3→0.5.4 (inherited), game-design 0.2.1→0.2.2, game-library 0.1.0→0.1.1 (inherited)|draft|
|#51|#1624|41|3d-previewer 0.1.2→0.1.4 (inherited), game-preview 0.1.0→0.1.2 (inherited)|draft|
|#52|#1625|36|game-library 0.1.0→0.1.1 (inherited)|draft|
|#53|#1626|49|3d-previewer 0.1.4→0.1.6, asset-studio 0.5.3→0.5.4 (inherited), game-design 0.2.1→0.2.2 (inherited), game-library 0.1.0→0.1.1 (inherited)|draft|
|#56|#1630|None|3d-previewer 0.1.2→0.1.7, asset-studio 0.5.4→0.5.7, core 0.3.1→0.3.2, desktop-pet 0.1.2→0.1.3, gear-zero-assets 0.1.2→0.1.5, gear-zero-help 0.3.3→0.3.5, gear-zero-sync 0.4.3→0.4.5, git-panel 0.4.0→0.4.1, godot-play 0.3.1→0.3.2, perforce 0.3.0→0.3.1, unreal-crash-triage 0.1.1→0.1.2, unreal-datatable 0.1.1→0.1.2, unreal-live 0.1.1→0.1.2, unreal-project 0.1.1→0.1.2|draft|
|#57|#1632,#1637|51|3d-previewer 0.1.2→0.1.4 (inherited), game-preview 0.1.0→0.1.2 (inherited)|draft|
|#58|#1631|55|gear-zero-help 0.3.4→0.3.6, gear-zero-sync 0.5.0→0.5.1|draft|
|#59|#1633|58|parent-only propagation; identical tree|draft|
|#60|#1635|47|3d-previewer 0.1.2→0.1.3 (inherited), asset-studio 0.5.4→0.5.5 (inherited), game-design 0.3.0→0.3.1, game-library 0.1.0→0.1.1 (inherited)|draft|
|#61|#1636|45|game-build 0.1.0→0.1.1|draft|
|#62|#1638|61|game-build 0.2.0→0.2.1|draft|
|#63|#1639|41|3d-previewer 0.1.2→0.1.4 (inherited), game-preview 0.1.0→0.1.4|draft|
|#64|#1641|57|3d-previewer 0.1.2→0.1.4 (inherited), game-preview 0.1.0→0.1.2 (inherited)|draft|
|#65|#1640|54|gear-zero-assets 0.1.5→0.1.6|draft|
|#66|#1642|40|game-preview 0.1.0→0.1.1 (inherited)|draft|
|#67|#1643|66|game-preview 0.1.1→0.1.5|draft|

Core descendants requiring propagation: #1602, #1606, #1608, #1609, #1613, #1614, #1616, #1618, #1620, #1621, #1623, #1624, #1625, #1626, #1630, #1631, #1632, #1633, #1634, #1635, #1636, #1637, #1638, #1639, #1640, #1641, #1642, #1643

Reservations: G17 Game Preview 0.1.6; G27 3d-previewer 0.1.8.

## Effective package input fingerprints

|Plugin PR|Corrected plugin head|Package|Version|SHA-256 of normalized source inputs|
|---|---|---|---|---|
|#36|`a96eb6d8283c2c4fb36a0b5f73a4505738a00671`|game-library|0.1.1|`ede76a1ef0677348a2f0d658b568e707c1571e942a4521c5084f4ff054ad1b93`|
|#39|`2777da99962edcb9ba12617ef6085dddba928096`|3d-previewer|0.1.3|`9f13a28c3ba2bbcf8b0b818e5fad5cba2f3b68d971734bd687bb1631091807ea`|
|#39|`2777da99962edcb9ba12617ef6085dddba928096`|asset-studio|0.5.4|`6f6e7b3f75367ad7304c2e7d2999bc03190a2484241fce338ab2c33e4e9e24d2`|
|#39|`2777da99962edcb9ba12617ef6085dddba928096`|game-library|0.1.1|`ede76a1ef0677348a2f0d658b568e707c1571e942a4521c5084f4ff054ad1b93`|
|#40|`5bd5eafc754a37b51f4fda55cc273a1d4888e733`|game-preview|0.1.1|`655a37bf7ba33de3a150bf6d01f94010e5541c1d29d3fcd4636e08674dc9dd5a`|
|#41|`e1e2184793fc51593f1d202a227cccb8d955420f`|3d-previewer|0.1.4|`8507a8f9cf305feac84211895098930d148f86fd5c62bb8d9c2889c0a6133529`|
|#41|`e1e2184793fc51593f1d202a227cccb8d955420f`|game-preview|0.1.2|`7767cd08984e692ee64818d5225eb47f627c8feef2ae9d83a53802c7f490370a`|
|#44|`e164a64a0abab7481d8046270e175827391a0242`|3d-previewer|0.1.4|`8507a8f9cf305feac84211895098930d148f86fd5c62bb8d9c2889c0a6133529`|
|#44|`e164a64a0abab7481d8046270e175827391a0242`|game-preview|0.1.3|`7c3234eb96673f7f6feb0852b013bd71839cab899ba0369f5322f6b4d6857827`|
|#46|`55b065115278a4b64d4906d5d3dd2c524122f0c2`|3d-previewer|0.1.3|`9f13a28c3ba2bbcf8b0b818e5fad5cba2f3b68d971734bd687bb1631091807ea`|
|#46|`55b065115278a4b64d4906d5d3dd2c524122f0c2`|asset-studio|0.5.5|`a231c39ffd73574af857064a5e370fb358cc83f8d67afd218be84aa1d8ab5395`|
|#46|`55b065115278a4b64d4906d5d3dd2c524122f0c2`|game-library|0.1.1|`ede76a1ef0677348a2f0d658b568e707c1571e942a4521c5084f4ff054ad1b93`|
|#47|`6c5fc45a66a90a348f2f3ea9b19b7e470fa80d13`|3d-previewer|0.1.3|`9f13a28c3ba2bbcf8b0b818e5fad5cba2f3b68d971734bd687bb1631091807ea`|
|#47|`6c5fc45a66a90a348f2f3ea9b19b7e470fa80d13`|asset-studio|0.5.5|`a231c39ffd73574af857064a5e370fb358cc83f8d67afd218be84aa1d8ab5395`|
|#47|`6c5fc45a66a90a348f2f3ea9b19b7e470fa80d13`|game-library|0.1.1|`ede76a1ef0677348a2f0d658b568e707c1571e942a4521c5084f4ff054ad1b93`|
|#48|`ce96633027318165b4d641d7426f78f99c420a73`|3d-previewer|0.1.3|`9f13a28c3ba2bbcf8b0b818e5fad5cba2f3b68d971734bd687bb1631091807ea`|
|#48|`ce96633027318165b4d641d7426f78f99c420a73`|asset-studio|0.5.6|`98a7cd8bf1aaa56ccf1ada1b2d5fce29bc20c47a71cfb9afea596bcaf6989a71`|
|#48|`ce96633027318165b4d641d7426f78f99c420a73`|game-library|0.1.1|`ede76a1ef0677348a2f0d658b568e707c1571e942a4521c5084f4ff054ad1b93`|
|#49|`1b772c830bfc9dda8e66f96a7b14c2f8757e401b`|3d-previewer|0.1.5|`3e2481de1b2210e77dbdb522008a804834db170fb7f1e3e542ee19a8669f6020`|
|#49|`1b772c830bfc9dda8e66f96a7b14c2f8757e401b`|asset-studio|0.5.4|`6f6e7b3f75367ad7304c2e7d2999bc03190a2484241fce338ab2c33e4e9e24d2`|
|#49|`1b772c830bfc9dda8e66f96a7b14c2f8757e401b`|game-design|0.2.2|`1f8a0ddb6218bb721fae5735f2c1b3eda2fd49741a4be0a1a9127e8d4be38bcb`|
|#49|`1b772c830bfc9dda8e66f96a7b14c2f8757e401b`|game-library|0.1.1|`ede76a1ef0677348a2f0d658b568e707c1571e942a4521c5084f4ff054ad1b93`|
|#51|`21df26145d8bbadb9d4284e0266554a51da0fedf`|3d-previewer|0.1.4|`8507a8f9cf305feac84211895098930d148f86fd5c62bb8d9c2889c0a6133529`|
|#51|`21df26145d8bbadb9d4284e0266554a51da0fedf`|game-preview|0.1.2|`7767cd08984e692ee64818d5225eb47f627c8feef2ae9d83a53802c7f490370a`|
|#52|`7f3141fb6863373f41fb7e944cb5e796f7c72f67`|game-library|0.1.1|`ede76a1ef0677348a2f0d658b568e707c1571e942a4521c5084f4ff054ad1b93`|
|#53|`b62ce5b4e865d8a705431aa5c129240a9f57a046`|3d-previewer|0.1.6|`49dcf8362998c41cfc9449c724cb8556e11587f6885619a7b30497d78cc6ea4d`|
|#53|`b62ce5b4e865d8a705431aa5c129240a9f57a046`|asset-studio|0.5.4|`6f6e7b3f75367ad7304c2e7d2999bc03190a2484241fce338ab2c33e4e9e24d2`|
|#53|`b62ce5b4e865d8a705431aa5c129240a9f57a046`|game-design|0.2.2|`1f8a0ddb6218bb721fae5735f2c1b3eda2fd49741a4be0a1a9127e8d4be38bcb`|
|#53|`b62ce5b4e865d8a705431aa5c129240a9f57a046`|game-library|0.1.1|`ede76a1ef0677348a2f0d658b568e707c1571e942a4521c5084f4ff054ad1b93`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|3d-previewer|0.1.7|`7b7123b9024077822737c2152a554d072a208553a21ac270157be69301e2ddd1`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|asset-studio|0.5.7|`08fe52bdb0f4a084dfa1caa2b6f295941393b7ebdd71af77d06204760b40db82`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|core|0.3.2|`332c39faf6622ddc51362a961509e30e0966823df594059fb4523fd068663a35`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|desktop-pet|0.1.3|`6cc8e85f5f2899b1ab42938a0bcab4963d6755e8341ae4eb49a812fb5188fd4d`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|gear-zero-assets|0.1.5|`75c552297b469a31079f0ac277453f656e575e5804ff7dedf114d3663762e96e`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|gear-zero-help|0.3.5|`15a7565e338fd49862f5b9b84733dae66670e9cf0eceb69af87afc3f7c1ba37c`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|gear-zero-sync|0.4.5|`62a6a2b59417845f7bc98a9cfc9ed8233adfe429b399dd222fe863dd720067e6`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|git-panel|0.4.1|`8853d539c14bae8d6dd5b7736bf8741b881027ac1619f827431abf0601e2c597`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|godot-play|0.3.2|`629081b806f1a1ae627d16eae677f4406e3c8d7a0316fba19f7127bad569f831`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|perforce|0.3.1|`356f66b765429b6b3b08aae1ec42637cf4b6a8f0a2227108a1f008a86a885c57`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|unreal-crash-triage|0.1.2|`fa294c55b100c4dbb2454dd040bd33110b08fd024457f89ef3ec8ab537c20a78`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|unreal-datatable|0.1.2|`cf21204ce4e1a80e535baa82cd892cb1a2b1fa8b51f562f939c3b865374fb11d`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|unreal-live|0.1.2|`2c8751dce3df2944d69428569e4feee1b7c1243729fefa779618af9e0625e815`|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|unreal-project|0.1.2|`a00414c2108619b52cd7185097bee40b764bc7e1847793a5d627a9af9c67f60a`|
|#57|`2c7f77e3b5be874a12c7a56df6259a44886c4f64`|3d-previewer|0.1.4|`8507a8f9cf305feac84211895098930d148f86fd5c62bb8d9c2889c0a6133529`|
|#57|`2c7f77e3b5be874a12c7a56df6259a44886c4f64`|game-preview|0.1.2|`7767cd08984e692ee64818d5225eb47f627c8feef2ae9d83a53802c7f490370a`|
|#58|`b0a14970a1460d5c2ca3a90d9ad7c298c8b1c0df`|gear-zero-help|0.3.6|`4f03dc0f29b949137d84f5cde0192f130d411b32d4768842988fe7a2ad9dc812`|
|#58|`b0a14970a1460d5c2ca3a90d9ad7c298c8b1c0df`|gear-zero-sync|0.5.1|`cfccfefec3ca0f3e64fcdcb28f8205e4f050d80575947284102dbd288a4f9adb`|
|#60|`079f09bef04f48de7b0bf686c33fbc26fdb78dd0`|3d-previewer|0.1.3|`9f13a28c3ba2bbcf8b0b818e5fad5cba2f3b68d971734bd687bb1631091807ea`|
|#60|`079f09bef04f48de7b0bf686c33fbc26fdb78dd0`|asset-studio|0.5.5|`a231c39ffd73574af857064a5e370fb358cc83f8d67afd218be84aa1d8ab5395`|
|#60|`079f09bef04f48de7b0bf686c33fbc26fdb78dd0`|game-design|0.3.1|`a08ca665d087604f87d7e0711a8576fcb2c746a4c2cb0718b04a76a99a3b08c6`|
|#60|`079f09bef04f48de7b0bf686c33fbc26fdb78dd0`|game-library|0.1.1|`ede76a1ef0677348a2f0d658b568e707c1571e942a4521c5084f4ff054ad1b93`|
|#61|`62353192fa1794d7a51ae6f6a62b0e90f9a6ea76`|game-build|0.1.1|`b6ba88742c26eede676af6e05c481730998858059afb029a3e5d5b807d2ea80b`|
|#62|`cfaf8acaf6de8d972b80d75c814bb07964a09e9e`|game-build|0.2.1|`8c614b3c1d6eaa9ba6167462d3ef601d9b4fb99f87a4bbc1596c9c11911a9446`|
|#63|`659b37f7f46647d7e38c36a6a7676cea0539874d`|3d-previewer|0.1.4|`8507a8f9cf305feac84211895098930d148f86fd5c62bb8d9c2889c0a6133529`|
|#63|`659b37f7f46647d7e38c36a6a7676cea0539874d`|game-preview|0.1.4|`7457f3f4ef4c2c28f097c3613255cced5a2b177c12789fc10a91eb0a8e8aaf92`|
|#64|`41943910e623f17955455f14fcb12497634e47ce`|3d-previewer|0.1.4|`8507a8f9cf305feac84211895098930d148f86fd5c62bb8d9c2889c0a6133529`|
|#64|`41943910e623f17955455f14fcb12497634e47ce`|game-preview|0.1.2|`7767cd08984e692ee64818d5225eb47f627c8feef2ae9d83a53802c7f490370a`|
|#65|`121c16ab0b0e0e878cc90c80fd4b878b691300e5`|gear-zero-assets|0.1.6|`15ac0308129165961fd331bc71f20e9cf6fa20e5cbe56d2b496b6a58dc1d7251`|
|#66|`bd4f61b222a98ecd4fe030828b6bce153e868a11`|game-preview|0.1.1|`655a37bf7ba33de3a150bf6d01f94010e5541c1d29d3fcd4636e08674dc9dd5a`|
|#67|`32a555fa36de27e8d83ad077a22edcb2d460d257`|game-preview|0.1.5|`67cf5f7a80cbd4a82b096818001bfba85898e5e38b6337e12aa7d990d9064dc9`|

## Later upstream-main drift: plugin #56 / core #1630

After the batch was reviewed, plugin main advanced from the immutable source
baseline `3fd21436667087c9ad93ff0e6517c6f8ce848508` to observed target
`bdaf919f463f7a23e6326972b86aa65dc22d2bd8` (merged plugin PR #20).
Only unreal-insights handlers, tests and manifest changed upstream. Its 0.1.2
source artifact differs from #56, so #56 now reserves unreal-insights 0.1.3.
This supplement supersedes the earlier matrix's implicit #56 insights 0.1.2
slot. The source baseline, original parents and runtime proof remain fixed;
no upstream source is rebased or imported into #56. The durable target-main
ref is checked separately at the exact observed hash before every write.
No other associated PR inherits #56's insights fingerprint. G17 preview
0.1.6 and G27 3d-previewer 0.1.8 remain unused by the observed main tree.
The associated 34 PR source trees still occupy 86 unique slots; including
observed main occupies 87 slots, with no distinct-fingerprint collision.
Registry availability was not queried and no registry publication occurred.

|Plugin PR|Corrected plugin head|Package|Version|SHA-256 of normalized source inputs|
|---|---|---|---|---|
|#56|`6751ad61a086cdbb73448d5496bb1c98bceba3e2`|unreal-insights|0.1.3|`40618beb2062a4548f21474b852bbc57f6636736edba9b6e792e1b561993b2c9`|
