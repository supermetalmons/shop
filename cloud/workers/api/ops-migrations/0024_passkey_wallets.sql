CREATE TABLE passkey_accounts (
  user_id TEXT NOT NULL PRIMARY KEY,
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE passkey_credentials (
  credential_id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES passkey_accounts(user_id),
  cose_public_key TEXT NOT NULL,
  x TEXT NOT NULL CHECK (length(x) = 66),
  y TEXT NOT NULL CHECK (length(y) = 66),
  sign_count INTEGER NOT NULL CHECK (sign_count >= 0),
  registered_at_ms INTEGER NOT NULL,
  UNIQUE (user_id, credential_id)
) STRICT;

CREATE TABLE passkey_wallets (
  user_id TEXT NOT NULL REFERENCES passkey_accounts(user_id),
  network TEXT NOT NULL,
  address TEXT NOT NULL,
  deployment_profile TEXT NOT NULL,
  signing_credential_id TEXT NOT NULL,
  FOREIGN KEY (user_id, signing_credential_id) REFERENCES passkey_credentials(user_id, credential_id),
  PRIMARY KEY (user_id, network),
  UNIQUE (network, address)
) STRICT;

CREATE TABLE passkey_challenges (
  challenge_id TEXT NOT NULL PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('register', 'login')),
  challenge TEXT NOT NULL,
  user_id TEXT,
  expires_at_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX passkey_challenges_expiry ON passkey_challenges(expires_at_ms);

CREATE TABLE passkey_sessions (
  secret_hash TEXT NOT NULL PRIMARY KEY,
  credential_id TEXT NOT NULL REFERENCES passkey_credentials(credential_id),
  expires_at_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX passkey_sessions_expiry ON passkey_sessions(expires_at_ms);

CREATE TABLE passkey_nfc_claims (
  network TEXT NOT NULL,
  collection TEXT NOT NULL,
  wallet TEXT NOT NULL,
  token_id INTEGER NOT NULL CHECK (token_id BETWEEN 1 AND 777),
  request_id TEXT NOT NULL,
  finalized INTEGER NOT NULL DEFAULT 0 CHECK (finalized IN (0, 1)),
  PRIMARY KEY (network, collection, wallet, token_id)
) STRICT;

CREATE TABLE passkey_transfer_intents (
  intent_id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES passkey_accounts(user_id),
  network TEXT NOT NULL,
  collection TEXT NOT NULL,
  token_id INTEGER NOT NULL,
  recipient TEXT NOT NULL,
  safe_nonce TEXT NOT NULL,
  safe_hash TEXT NOT NULL,
  authorization TEXT CHECK (authorization IS NULL OR json_valid(authorization)),
  deadline_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX passkey_transfer_intents_expiry ON passkey_transfer_intents(expires_at_ms);
