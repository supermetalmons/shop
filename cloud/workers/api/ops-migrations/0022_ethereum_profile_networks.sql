CREATE TABLE ethereum_network_profiles (
  chain_id INTEGER NOT NULL CHECK (chain_id IN (1, 31337)),
  wallet TEXT NOT NULL CHECK (length(wallet) = 42 AND substr(wallet, 1, 2) = '0x' AND substr(wallet, 3) NOT GLOB '*[^0-9a-f]*'),
  email TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (chain_id, wallet)
) STRICT;

CREATE TABLE ethereum_network_profile_addresses (
  chain_id INTEGER NOT NULL,
  wallet TEXT NOT NULL,
  address_id TEXT NOT NULL CHECK (length(address_id) = 20),
  address_json TEXT NOT NULL CHECK (json_valid(address_json)),
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (chain_id, wallet, address_id),
  FOREIGN KEY (chain_id, wallet) REFERENCES ethereum_network_profiles(chain_id, wallet)
) STRICT;
CREATE INDEX ethereum_network_profile_addresses_recent
  ON ethereum_network_profile_addresses(chain_id, wallet, created_at_ms DESC);

-- Existing tables remain the Sepolia store, including during mixed-version rollout.
CREATE TRIGGER ethereum_network_profile_address_conflict_guard
BEFORE INSERT ON ethereum_network_profile_addresses
WHEN EXISTS (
  SELECT 1 FROM ethereum_network_profile_addresses
  WHERE chain_id = NEW.chain_id AND wallet = NEW.wallet AND address_id = NEW.address_id
    AND NOT (
      json_extract(address_json, '$.id') IS json_extract(NEW.address_json, '$.id') AND
      json_extract(address_json, '$.encrypted') IS json_extract(NEW.address_json, '$.encrypted') AND
      json_extract(address_json, '$.country') IS json_extract(NEW.address_json, '$.country') AND
      json_extract(address_json, '$.countryCode') IS json_extract(NEW.address_json, '$.countryCode') AND
      json_extract(address_json, '$.hint') IS json_extract(NEW.address_json, '$.hint') AND
      json_extract(address_json, '$.email') IS json_extract(NEW.address_json, '$.email')
    )
)
BEGIN
  SELECT RAISE(ABORT, 'profile address id conflict');
END;

CREATE TRIGGER ethereum_network_profile_address_idempotent_insert
BEFORE INSERT ON ethereum_network_profile_addresses
WHEN EXISTS (
  SELECT 1 FROM ethereum_network_profile_addresses
  WHERE chain_id = NEW.chain_id AND wallet = NEW.wallet AND address_id = NEW.address_id
    AND json_extract(address_json, '$.id') IS json_extract(NEW.address_json, '$.id')
    AND json_extract(address_json, '$.encrypted') IS json_extract(NEW.address_json, '$.encrypted')
    AND json_extract(address_json, '$.country') IS json_extract(NEW.address_json, '$.country')
    AND json_extract(address_json, '$.countryCode') IS json_extract(NEW.address_json, '$.countryCode')
    AND json_extract(address_json, '$.hint') IS json_extract(NEW.address_json, '$.hint')
    AND json_extract(address_json, '$.email') IS json_extract(NEW.address_json, '$.email')
)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER ethereum_network_profile_address_update_guard
BEFORE UPDATE ON ethereum_network_profile_addresses
BEGIN
  SELECT RAISE(ABORT, 'profile addresses are immutable');
END;

CREATE TRIGGER ethereum_network_profile_address_delete_guard
BEFORE DELETE ON ethereum_network_profile_addresses
BEGIN
  SELECT RAISE(ABORT, 'profile addresses are immutable');
END;
