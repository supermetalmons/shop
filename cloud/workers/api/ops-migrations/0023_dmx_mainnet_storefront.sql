CREATE TABLE dmx_mainnet_storefront (
  controller_address TEXT PRIMARY KEY NOT NULL CHECK (
    length(controller_address) = 42 AND substr(controller_address, 1, 2) = '0x'
    AND substr(controller_address, 3) NOT GLOB '*[^0-9a-f]*'
  ),
  visible INTEGER NOT NULL CHECK (visible IN (0, 1))
) STRICT;
