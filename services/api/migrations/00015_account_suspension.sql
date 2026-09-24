-- Account suspension (#747): an operator's switch that stops an abusive account without deleting
-- it, so the evidence stays and the decision can be reversed.
--
-- In `api`, unqualified, for 00002's reasons: `public` is Prisma-shaped and a column on "User"
-- would be drift there, and -- the reason that matters here -- a row keyed by user id with **no
-- foreign key** is what lets an operator suspend first and investigate later without the row
-- blocking a later deletion. What a suspension *does* is not in this table: it is enforced where
-- tokens are minted (internal/server) and made immediate by an authorization-epoch bump
-- (org.Session.SuspendAccount), so the relay drops the account's sockets at once.

-- +goose Up

-- +goose StatementBegin
CREATE TABLE account_suspension (
  user_id      TEXT        PRIMARY KEY,
  suspended_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Free text from the operator ("spam", "TURN abuse, ticket 123"). Shown by `cadre-api admin`,
  -- never to the account holder.
  reason       TEXT        NOT NULL DEFAULT '',
  CONSTRAINT account_suspension_user_nonempty CHECK (user_id <> '')
);
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
DROP TABLE IF EXISTS account_suspension;
-- +goose StatementEnd
