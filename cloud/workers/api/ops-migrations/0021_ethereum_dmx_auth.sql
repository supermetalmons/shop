CREATE TABLE ethereum_auth_challenges_next (
  challenge_id TEXT PRIMARY KEY NOT NULL,
  wallet TEXT NOT NULL CHECK (length(wallet) = 42 AND substr(wallet, 1, 2) = '0x' AND substr(wallet, 3) NOT GLOB '*[^0-9a-f]*'),
  chain_id INTEGER NOT NULL,
  drop_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  message TEXT NOT NULL,
  issued_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  consumed_at_ms INTEGER,
  CHECK (
    (drop_id = '111k_devnet' AND chain_id IN (31337, 11155111)) OR
    (drop_id = 'divination_machina_x_testnet' AND chain_id = 11155111) OR
    (drop_id = 'divination_machina_x' AND chain_id = 1)
  )
) STRICT;

INSERT INTO ethereum_auth_challenges_next
  (challenge_id, wallet, chain_id, drop_id, origin, message, issued_at_ms, expires_at_ms, consumed_at_ms)
SELECT challenge_id, wallet, chain_id, drop_id, origin, message, issued_at_ms, expires_at_ms, consumed_at_ms
FROM ethereum_auth_challenges;

DROP TABLE ethereum_auth_challenges;
ALTER TABLE ethereum_auth_challenges_next RENAME TO ethereum_auth_challenges;
CREATE INDEX ethereum_auth_challenges_expiry ON ethereum_auth_challenges(expires_at_ms);

CREATE TABLE ethereum_auth_sessions_next (
  session_id TEXT PRIMARY KEY NOT NULL,
  challenge_id TEXT NOT NULL UNIQUE,
  secret_hash TEXT NOT NULL,
  wallet TEXT NOT NULL CHECK (length(wallet) = 42 AND substr(wallet, 1, 2) = '0x' AND substr(wallet, 3) NOT GLOB '*[^0-9a-f]*'),
  chain_id INTEGER NOT NULL,
  drop_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  CHECK (
    (drop_id = '111k_devnet' AND chain_id IN (31337, 11155111)) OR
    (drop_id = 'divination_machina_x_testnet' AND chain_id = 11155111) OR
    (drop_id = 'divination_machina_x' AND chain_id = 1)
  )
) STRICT;

INSERT INTO ethereum_auth_sessions_next
  (session_id, challenge_id, secret_hash, wallet, chain_id, drop_id, origin, created_at_ms, expires_at_ms)
SELECT session_id, challenge_id, secret_hash, wallet, chain_id, drop_id, origin, created_at_ms, expires_at_ms
FROM ethereum_auth_sessions;

DROP TABLE ethereum_auth_sessions;
ALTER TABLE ethereum_auth_sessions_next RENAME TO ethereum_auth_sessions;
CREATE INDEX ethereum_auth_sessions_expiry ON ethereum_auth_sessions(expires_at_ms);
