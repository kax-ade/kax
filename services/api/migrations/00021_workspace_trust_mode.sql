-- Record who a workspace trusts with its sessions, and make every workspace a trusted-relay one.
--
-- `trusted` means the relay operator is trusted: TLS protects traffic in transit and the relay's
-- authorization is what keeps members apart. `private` is the zero-trust mode -- the relay sees
-- only ciphertext and every key is sealed device to device -- and it is a **future feature**: the
-- alpha's customers do not need it, and the key distribution it requires was the largest single
-- source of alpha bugs. See DESIGN.md §10.
--
-- # The backfill
--
-- `ADD COLUMN ... DEFAULT 'trusted' NOT NULL` writes `trusted` into every existing row, which is
-- the point: every workspace that exists today becomes a trusted-relay workspace on upgrade.
--
-- # Why the constraint admits only `trusted`
--
-- The route refuses `private` before it writes (the 400 in `createWorkspace`), and this constraint
-- refuses it too, so no other write path -- a later route, a hand-run statement, an old replica
-- during a rolling deploy -- can create a private workspace the rest of the system does not
-- implement. Shipping private mode means widening this constraint in its own migration, on purpose.
--
-- # During a rolling deploy
--
-- A replica that predates this migration decodes `POST /workspaces` without `trustMode`, so it
-- answers `{"trustMode":"private"}` by creating a *trusted* workspace rather than with the 400. The
-- invariant still holds -- no private row can exist -- and the desktop never sends `private`, so
-- only a hand-made request can see the difference, and only until the old replicas drain.

-- +goose Up

-- +goose StatementBegin
ALTER TABLE public."Workspace" ADD COLUMN IF NOT EXISTS "trustMode" text DEFAULT 'trusted' NOT NULL;
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Workspace"
  ADD CONSTRAINT "Workspace_trustMode_trusted_only" CHECK ("trustMode" = 'trusted');
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
ALTER TABLE public."Workspace" DROP CONSTRAINT IF EXISTS "Workspace_trustMode_trusted_only";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Workspace" DROP COLUMN IF EXISTS "trustMode";
-- +goose StatementEnd
