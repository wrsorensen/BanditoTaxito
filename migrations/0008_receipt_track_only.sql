-- v1.17.0 / api-v1.12.0: "Just for memory and tracking" checkbox on receipts.
-- 'Yes' = never counted as a tax expense (estimate, CPA totals). NULL/empty = a normal receipt.
-- Apply this BEFORE deploying api-v1.12.0: saving a receipt writes this column.
ALTER TABLE receipts ADD COLUMN track_only TEXT;
