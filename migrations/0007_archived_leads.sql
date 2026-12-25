-- An archived lead is hidden from the lists but keeps everything. Null means not archived.
ALTER TABLE leads ADD COLUMN archived_at INTEGER;
