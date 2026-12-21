-- v1.12.0 / api-v1.8.0: Income + tax payments made.
-- Same per-user shape as receipts: record IDs come from the app (retry-safe), soft delete, edit stamps.
-- Never add SSN or bank/account number columns here.

CREATE TABLE IF NOT EXISTS income (
  user_id INTEGER NOT NULL,
  income_id TEXT NOT NULL,
  timestamp TEXT, paid_date TEXT, payer TEXT, amount REAL,
  method TEXT, form_1099 TEXT, work_entry_id TEXT, notes TEXT, sync_source TEXT,
  deleted TEXT, deleted_at TEXT, delete_reason TEXT, updated_at TEXT, updated_source TEXT,
  PRIMARY KEY (user_id, income_id)
);

CREATE TABLE IF NOT EXISTS tax_payments (
  user_id INTEGER NOT NULL,
  payment_id TEXT NOT NULL,
  timestamp TEXT, paid_date TEXT, amount REAL,
  agency TEXT, state TEXT, tax_year INTEGER, period TEXT, notes TEXT, sync_source TEXT,
  deleted TEXT, deleted_at TEXT, delete_reason TEXT, updated_at TEXT, updated_source TEXT,
  PRIMARY KEY (user_id, payment_id)
);
