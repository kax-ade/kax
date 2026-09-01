-- A workspace's own name for a machine, layered over the name the machine's daemon advertises.
--
-- # What the two columns mean now
--
-- `name` was "the machine's name", set once at enrolment and never writable again. It is redefined
-- here as **the default the daemon advertises** — still seeded at enrolment from
-- `EnrollMachineWithKeyRequest.name`, and from now on kept in step with what the daemon says on its
-- uplink. `nameOverride` is this workspace's own choice, and NULL means it has not made one.
--
-- The effective name is `COALESCE("nameOverride", name)`, resolved in `toMachineInfo` — the one
-- place a `MachineInfo` is made — so every reader agrees without any of them knowing this rule.
--
-- # Why one nullable column rather than a value plus a flag
--
-- The alternative was `defaultName text` + `nameOverridden boolean`, keeping `name` as the effective
-- value. That pair can disagree with itself: a true flag beside a value equal to the default, or a
-- false one beside a value that is not. A single nullable override has no second field to contradict,
-- and needs no backfill to decide what each existing row's flag should have been.
--
-- # Why no backfill, and why that is safe
--
-- Every existing row gets NULL, i.e. "follows the daemon's default". That does *not* mean existing
-- names are about to be replaced by hostnames: a daemon advertises a default only when its operator
-- configured one, and no daemon that exists today has. A machine enrolled with `--name build-box`
-- keeps `build-box` until somebody deliberately sets a default on that box.
--
-- The corollary is that `--name` at enrolment means "the initial default", not "an override".

-- +goose Up

-- +goose StatementBegin
ALTER TABLE public."Machine"
    ADD COLUMN IF NOT EXISTS "nameOverride" text;
-- +goose StatementEnd

-- +goose StatementBegin
-- An empty override is the one value that would be worse than none: `COALESCE` would resolve it, so
-- the machine would render as a blank row rather than falling back to its default. The route refuses
-- `""` already (`MachineUpdateRequest.name` is `.min(1)` or null); this catches the next writer.
ALTER TABLE public."Machine"
    ADD CONSTRAINT "Machine_nameOverride_nonempty" CHECK (
        "nameOverride" IS NULL OR length("nameOverride") > 0
    );
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
ALTER TABLE public."Machine"
    DROP CONSTRAINT IF EXISTS "Machine_nameOverride_nonempty";
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE public."Machine"
    DROP COLUMN IF EXISTS "nameOverride";
-- +goose StatementEnd
