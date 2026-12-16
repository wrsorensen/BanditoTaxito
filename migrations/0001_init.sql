-- Bandito Taxito D1 schema v1 (Phase 2).
-- Every record belongs to one user. Record IDs come from the app, so a
-- retried save hits the primary key and is ignored instead of duplicated.

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_seen_at TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  user_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  value TEXT,
  notes TEXT,
  PRIMARY KEY (user_id, key)
);

CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  default_site TEXT,
  contact TEXT,
  notes TEXT,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS work_log (
  user_id INTEGER NOT NULL,
  entry_id TEXT NOT NULL,
  timestamp TEXT, client TEXT, site TEXT, work_date TEXT,
  start_time TEXT, end_time TEXT, hours REAL, status TEXT,
  work_performed TEXT, notes TEXT,
  start_odometer REAL, end_odometer REAL, miles REAL, ready_for_report TEXT,
  photo_urls TEXT, receipt_urls TEXT, created_by TEXT, sync_source TEXT,
  pay_type TEXT, work_span TEXT, work_start_date TEXT, work_end_date TEXT,
  billable_days REAL, rate REAL, estimated_pay REAL,
  deleted TEXT, deleted_at TEXT, delete_reason TEXT, updated_at TEXT, updated_source TEXT,
  PRIMARY KEY (user_id, entry_id)
);

CREATE TABLE IF NOT EXISTS mileage (
  user_id INTEGER NOT NULL,
  mileage_id TEXT NOT NULL,
  timestamp TEXT, client TEXT, site TEXT, trip_date TEXT,
  start_odometer REAL, end_odometer REAL, miles REAL,
  from_place TEXT, to_place TEXT, purpose TEXT, reimbursed TEXT, notes TEXT,
  sync_source TEXT, status TEXT,
  deleted TEXT, deleted_at TEXT, delete_reason TEXT, updated_at TEXT, updated_source TEXT,
  PRIMARY KEY (user_id, mileage_id)
);

CREATE TABLE IF NOT EXISTS receipts (
  user_id INTEGER NOT NULL,
  receipt_id TEXT NOT NULL,
  timestamp TEXT, client TEXT, site TEXT, receipt_date TEXT,
  vendor TEXT, amount REAL, category TEXT, reimbursable TEXT, paid_by TEXT, notes TEXT,
  file_url TEXT, ai_status TEXT, sync_source TEXT,
  invoice_number TEXT, subtotal REAL, sales_tax REAL, payment_method TEXT, card_last4 TEXT,
  deleted TEXT, deleted_at TEXT, delete_reason TEXT, updated_at TEXT, updated_source TEXT,
  PRIMARY KEY (user_id, receipt_id)
);

CREATE TABLE IF NOT EXISTS notes (
  user_id INTEGER NOT NULL,
  note_id TEXT NOT NULL,
  timestamp TEXT, client TEXT, site TEXT, note_date TEXT,
  type TEXT, note TEXT, file_url TEXT, status TEXT, sync_source TEXT,
  deleted TEXT, deleted_at TEXT, delete_reason TEXT, updated_at TEXT, updated_source TEXT,
  PRIMARY KEY (user_id, note_id)
);

CREATE TABLE IF NOT EXISTS tax_notes (
  user_id INTEGER NOT NULL,
  tax_event_id TEXT NOT NULL,
  timestamp TEXT, event_date TEXT, type TEXT, amount REAL, notes TEXT, status TEXT,
  deleted TEXT, deleted_at TEXT, delete_reason TEXT, updated_at TEXT, updated_source TEXT,
  PRIMARY KEY (user_id, tax_event_id)
);

CREATE TABLE IF NOT EXISTS feedback (
  user_id INTEGER NOT NULL,
  feedback_id TEXT NOT NULL,
  timestamp TEXT, type TEXT, message TEXT, contact TEXT, app_version TEXT,
  page_url TEXT, user_agent TEXT, sync_source TEXT, status TEXT,
  deleted TEXT, deleted_at TEXT, delete_reason TEXT, updated_at TEXT, updated_source TEXT,
  PRIMARY KEY (user_id, feedback_id)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  timestamp TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT
);

CREATE TABLE IF NOT EXISTS receipt_drafts (
  user_id INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  state TEXT NOT NULL,
  data TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, request_id)
);

CREATE TABLE IF NOT EXISTS active_sessions (
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log (user_id, id);
