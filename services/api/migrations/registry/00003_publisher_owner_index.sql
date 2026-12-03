-- +goose Up
-- PublishersOf filters by owner and returns names in order.
CREATE INDEX publisher_owner_name_idx ON publisher (owner_user_id, name);

-- +goose Down
DROP INDEX publisher_owner_name_idx;
