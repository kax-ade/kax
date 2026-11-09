-- Stable provider bindings; email alone never proves account ownership.
-- +goose Up
CREATE TABLE public."ClerkIdentity" (
    issuer text NOT NULL,
    subject text NOT NULL,
    "userId" text NOT NULL REFERENCES public."User"(id) ON DELETE CASCADE,
    "createdAt" timestamp(3) without time zone NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (issuer, subject),
    UNIQUE (issuer, "userId")
);

-- +goose Down
DROP TABLE public."ClerkIdentity";
