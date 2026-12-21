CREATE INDEX ethereum_crate_claims_order
  ON ethereum_crate_claims(chain_id, contract_address, order_id, receipt_id);

CREATE TABLE ethereum_checkout_expiry (
  checkout_id TEXT PRIMARY KEY REFERENCES ethereum_delivery_checkouts(checkout_id) ON DELETE CASCADE,
  chain_id INTEGER NOT NULL,
  contract_address TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE INDEX ethereum_checkout_expiry_due
  ON ethereum_checkout_expiry(chain_id, contract_address, expires_at_ms, checkout_id);

INSERT INTO ethereum_checkout_expiry (checkout_id, chain_id, contract_address, expires_at_ms)
  SELECT checkout_id, chain_id, contract_address, expires_at_ms
  FROM ethereum_delivery_checkouts AS checkout
  WHERE NOT EXISTS (SELECT 1 FROM ethereum_delivery_quotes WHERE checkout_id = checkout.checkout_id)
    AND NOT EXISTS (SELECT 1 FROM ethereum_delivery_checkout_attempts WHERE checkout_id = checkout.checkout_id);

CREATE TRIGGER ethereum_checkout_expiry_insert
AFTER INSERT ON ethereum_delivery_checkouts
BEGIN
  INSERT INTO ethereum_checkout_expiry (checkout_id, chain_id, contract_address, expires_at_ms)
  VALUES (NEW.checkout_id, NEW.chain_id, NEW.contract_address, NEW.expires_at_ms);
END;

CREATE TRIGGER ethereum_checkout_expiry_prepare
AFTER INSERT ON ethereum_delivery_quotes
WHEN NEW.checkout_id IS NOT NULL
BEGIN
  DELETE FROM ethereum_checkout_expiry WHERE checkout_id = NEW.checkout_id;
END;

CREATE TRIGGER ethereum_checkout_expiry_restore
AFTER DELETE ON ethereum_delivery_quotes
WHEN OLD.checkout_id IS NOT NULL
BEGIN
  INSERT INTO ethereum_checkout_expiry (checkout_id, chain_id, contract_address, expires_at_ms)
    SELECT checkout_id, chain_id, contract_address, expires_at_ms
    FROM ethereum_delivery_checkouts WHERE checkout_id = OLD.checkout_id;
END;
