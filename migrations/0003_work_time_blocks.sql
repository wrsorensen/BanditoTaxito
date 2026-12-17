-- v1.4.0: one work log can hold several time blocks (reopened after a call-back).
-- JSON array of {"start": "...", "end": "..."}; empty means the single start/end pair.
ALTER TABLE work_log ADD COLUMN time_blocks TEXT;
