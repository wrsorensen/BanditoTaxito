-- v1.18.0 / api-v1.13.0: "What's it for?" on receipts (My assets list lives in settings key 'assets').
-- Holds the asset id; NULL/empty = not tied to an asset.
-- Apply this BEFORE deploying api-v1.13.0: saving a receipt writes this column.
ALTER TABLE receipts ADD COLUMN asset_id TEXT;
