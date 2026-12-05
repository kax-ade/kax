# G29 source/reference upload planning

This follow-up is distinct from static-output slimming. It follows Gear Zero desktop
`39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`'s source planner, and stacks on the reviewed cloud
merge work in core draft #1631 and plugin draft #58. OAuth and protected workspaces are
outside scope.

A metadata-only plan applies the source service's actual 20,000-file, 256 MiB/file and 512 MiB
limits before hashing or staging. Only expendable reference files may stay local: chat/link
captures first, then loose references, then sheets; largest first with deterministic path ties.
Notes, keyframes, screens, dot entries, required source and cloud-held paths are protected.
Required overlimits refuse explicitly with actual totals and the largest paths. They cannot be
silently omitted as the old scanner did. Carried cloud source and any actually added build
recipe count toward limits; an existing recipe is already counted, while build settings sent
only in the manifest do not invent a source file.

The UI must review included and held-back paths/bytes, reserved carryover and blockers before
upload consent. The frozen operation records the exact accepted plan and revalidates it before
copy/transfer; source identity/change stamps (including same-size edits), growth, scope, base or carried
changes require a new review. No local file
is deleted. Strict three-way merge scans remain untrimmed so omissions cannot become removals.
No upload, public write or paid call is part of verification.

Legacy bound services without cloud path metadata protect every included file. Current services
that promise metadata fail explicitly when it is absent. Durable version stamps align with the
selected list; review state does not duplicate the inventory or private path names.
