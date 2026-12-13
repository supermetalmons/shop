CREATE TABLE dmx_mainnet_checkout_admission (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
  revision INTEGER NOT NULL CHECK (revision >= 1)
) STRICT;

INSERT INTO dmx_mainnet_checkout_admission (singleton, paused, revision) VALUES (1, 0, 1);
