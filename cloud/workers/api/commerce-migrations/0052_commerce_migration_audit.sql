CREATE TABLE commerce_migration_audit (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  migration_name TEXT NOT NULL,
  audit_key TEXT NOT NULL CHECK (length(audit_key) = 64),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms > 0),
  pending_attempt TEXT
) STRICT;
