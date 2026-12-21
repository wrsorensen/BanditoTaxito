-- v1.10.0: "Shared by" tracking (same idea as PV Dogleg).
-- share_tag: random tag on each user's Share link (/invite?r=tag). Made on first app load.
-- ref_by: email of the user whose Share link the requester opened (NULL = unknown / nobody).
ALTER TABLE users ADD COLUMN share_tag TEXT;
ALTER TABLE requests ADD COLUMN ref_by TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_share_tag ON users(share_tag);
