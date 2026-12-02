CREATE TABLE dmx_guest_sessions (
  session_id TEXT NOT NULL PRIMARY KEY CHECK (
    length(session_id) = 36
  ),
  secret_hash TEXT NOT NULL UNIQUE CHECK (
    length(secret_hash) = 64 AND
    secret_hash = lower(secret_hash) AND
    secret_hash NOT GLOB '*[^0-9a-f]*'
  ),
  auth_subject TEXT NOT NULL CHECK (
    length(auth_subject) = 41 AND
    auth_subject GLOB 'anon:????????-????-4???-????-????????????'
  ),
  origin_hostname TEXT NOT NULL CHECK (
    length(origin_hostname) BETWEEN 1 AND 253 AND
    origin_hostname = lower(origin_hostname)
  ),
  created_at_ms INTEGER NOT NULL CHECK (
    created_at_ms BETWEEN 0 AND 253402300799999
  ),
  refreshed_at_ms INTEGER NOT NULL CHECK (
    refreshed_at_ms BETWEEN created_at_ms AND 253402300799999
  ),
  expires_at_ms INTEGER NOT NULL CHECK (
    expires_at_ms BETWEEN refreshed_at_ms AND 253402300799999
  )
) STRICT;

CREATE INDEX dmx_guest_sessions_expires_at_ms
ON dmx_guest_sessions (expires_at_ms, session_id);
