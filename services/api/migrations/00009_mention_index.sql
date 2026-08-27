-- The durable @-mention index: who is owed an answer, in which conversation.
--
-- See `docs/superpowers/specs/2026-08-27-at-mentions-design.md`. Phase 1 held the badge counters in
-- daemon memory only, which left three things impossible for structural reasons rather than for want
-- of code:
--
--   * surviving a daemon restart -- the counters are rebuilt from the session's replay ring, the ring
--     is in memory, and a held message never reaches the vendor CLI so it is not in the transcript on
--     disk either. The ring was its only copy.
--   * badging a user for a machine that is **offline** -- the daemon that knows about the mention is
--     precisely the one that is not running.
--   * answering "where am I needed" across machines -- no single daemon has that view.
--
-- # Why this stores a count and not one row per mention
--
-- Issue #467 sketched pointer rows, `(sessionId, fromUserId, toUserId, seq, clearedAt)`, and this is
-- deliberately narrower: **the daemon is the only thing that can compute the count.** Clearing is
-- defined as "the mentioned person sent a message" (design D4), which is a fact about the session's
-- event stream, so a relay deriving its own count from rows would be a second computation of one
-- number -- and two computations of one number drift. The relay is a durable *mirror* of the daemon's
-- answer, which is the same reasoning that kept the badge off `SessionSummary` in Phase 1.
--
-- `lastFromUserId` and `lastAt` are carried anyway because they cost nothing and are what an inbox
-- view would need to render a row ("Alice, 10 minutes ago") without the relay having to derive
-- anything.
--
-- # No text, ever
--
-- Deliberately absent. The message content stays in the end-to-end encrypted event log; what the
-- relay learns is "who pinged whom, when, in which session", which is the same class of metadata it
-- already holds for presence, shares and roles. That is a real if modest privacy increment over
-- Phase 1 and was accepted as a stated trade (design §10), not overlooked.
--
-- # Why the machine id is in the key
--
-- A session id is minted by a daemon, so it is unique per machine and not globally. The primary key
-- carries the machine for the same reason `Session` does, and the cascade below is what makes a
-- de-registered machine take its mention rows with it rather than leaving badges pointing at
-- conversations nobody can open.
--
-- A row is **deleted rather than zeroed** when a count reaches zero: an absent row is the one
-- spelling of "nothing outstanding" here, exactly as an absent key is in the daemon's map and in the
-- `mention.state` event.

-- +goose Up

-- +goose StatementBegin
CREATE TABLE public."Mention" (
    "machineId" text NOT NULL,
    "sessionId" text NOT NULL,
    -- Who owes an answer. Not the sender; see `lastFromUserId` for that.
    "userId" text NOT NULL,
    count integer NOT NULL,
    "lastFromUserId" text,
    "lastAt" timestamp(3) without time zone,
    "updatedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."Mention"
    ADD CONSTRAINT "Mention_pkey" PRIMARY KEY ("machineId", "sessionId", "userId");
-- +goose StatementEnd

-- +goose StatementBegin
-- A zero would be a row saying "nothing", and an absent row already says that. Enforced rather than
-- left to the writer, because two spellings of "nothing outstanding" is how a badge ends up stuck at
-- zero on one client and absent on another.
ALTER TABLE ONLY public."Mention"
    ADD CONSTRAINT "Mention_count_check" CHECK (count > 0);
-- +goose StatementEnd

-- +goose StatementBegin
-- The read the badge actually performs: "everything I am owed", across every machine. Leading on
-- `userId` because that is the only query with no session or machine in hand.
CREATE INDEX "Mention_userId_idx" ON public."Mention" USING btree ("userId");
-- +goose StatementEnd

-- +goose StatementBegin
-- And the write's own shape: one session's rows are replaced wholesale on every change.
CREATE INDEX "Mention_machineId_sessionId_idx"
    ON public."Mention" USING btree ("machineId", "sessionId");
-- +goose StatementEnd

-- +goose StatementBegin
ALTER TABLE ONLY public."Mention"
    ADD CONSTRAINT "Mention_machineId_fkey" FOREIGN KEY ("machineId")
    REFERENCES public."Machine"(id) ON UPDATE CASCADE ON DELETE CASCADE;
-- +goose StatementEnd

-- +goose StatementBegin
-- The referenced pair for the composite foreign key below, exactly as migration 00008 added one to
-- `WorkspaceProject` for `ProjectCheckout`. `Session."id"` is already unique on its own, so this
-- constrains nothing new; Postgres simply requires a unique constraint on the *columns a foreign key
-- names*, and this key names both so that a mention row cannot be reparented to another machine.
CREATE UNIQUE INDEX "Session_id_machineId_key"
    ON public."Session" USING btree (id, "machineId");
-- +goose StatementEnd

-- +goose StatementBegin
-- **Rows must not outlive the conversation they point at.** Without this a removed session left its
-- mention rows behind, `MentionsForUser` kept seeding them, and the daemon -- which deliberately
-- ignores a seed for a session it does not hold -- could never clear them: a permanent badge
-- pointing at a dead chat, with nothing able to reply in it. Raised by an independent review.
ALTER TABLE ONLY public."Mention"
    ADD CONSTRAINT "Mention_machineId_sessionId_fkey" FOREIGN KEY ("machineId", "sessionId")
    REFERENCES public."Session"("machineId", id) ON UPDATE CASCADE ON DELETE CASCADE;
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TABLE IF EXISTS public."Mention";
-- +goose StatementEnd

-- +goose StatementBegin
-- After the table, or the index is still referenced by its foreign key.
DROP INDEX IF EXISTS public."Session_id_machineId_key";
-- +goose StatementEnd
