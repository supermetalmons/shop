ALTER TABLE ethereum_reveal_deployments ADD COLUMN effective_package_sha256 TEXT
  CHECK (effective_package_sha256 IS NULL OR (length(effective_package_sha256) = 64
    AND effective_package_sha256 NOT GLOB '*[^a-f0-9]*'
    AND effective_catalog_sha256 IS NOT NULL AND catalog_revision > 0));
ALTER TABLE ethereum_reveal_deployments ADD COLUMN origin_manifest_sha256 TEXT;
ALTER TABLE ethereum_reveal_deployments ADD COLUMN origin_collection_blocks_sha256 TEXT
  CHECK ((origin_manifest_sha256 IS NULL) = (origin_collection_blocks_sha256 IS NULL));

CREATE TABLE ethereum_reveal_catalog_versions (
  catalog_version TEXT PRIMARY KEY NOT NULL CHECK (
    catalog_version GLOB '111k-v[1-9]*' AND length(catalog_version) <= 15
    AND substr(catalog_version, 7) NOT GLOB '*[^0-9]*'),
  manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64 AND manifest_sha256 NOT GLOB '*[^a-f0-9]*'),
  collection_blocks_sha256 TEXT NOT NULL CHECK (length(collection_blocks_sha256) = 64 AND collection_blocks_sha256 NOT GLOB '*[^a-f0-9]*')
) STRICT;

CREATE TRIGGER ethereum_reveal_catalog_version_conflict
BEFORE INSERT ON ethereum_reveal_catalog_versions
WHEN EXISTS (SELECT 1 FROM ethereum_reveal_catalog_versions
  WHERE catalog_version = NEW.catalog_version
    AND (manifest_sha256 <> NEW.manifest_sha256 OR collection_blocks_sha256 <> NEW.collection_blocks_sha256))
BEGIN
  SELECT RAISE(ABORT, 'reveal catalog version already has a different manifest or collection blocks');
END;

CREATE TRIGGER ethereum_reveal_catalog_version_immutable
BEFORE UPDATE ON ethereum_reveal_catalog_versions
BEGIN
  SELECT RAISE(ABORT, 'reveal catalog version is immutable');
END;

CREATE TRIGGER ethereum_reveal_catalog_version_no_delete
BEFORE DELETE ON ethereum_reveal_catalog_versions
BEGIN
  SELECT RAISE(ABORT, 'reveal catalog version is permanent');
END;

CREATE TABLE ethereum_reveal_legacy_catalog_manifests (
  catalog_version TEXT PRIMARY KEY NOT NULL,
  manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64 AND manifest_sha256 NOT GLOB '*[^a-f0-9]*')
) STRICT;

CREATE TRIGGER ethereum_reveal_legacy_manifest_conflict
BEFORE INSERT ON ethereum_reveal_legacy_catalog_manifests
WHEN EXISTS (SELECT 1 FROM ethereum_reveal_legacy_catalog_manifests
  WHERE catalog_version = NEW.catalog_version AND manifest_sha256 <> NEW.manifest_sha256)
  OR EXISTS (SELECT 1 FROM ethereum_reveal_catalog_versions
    WHERE catalog_version = NEW.catalog_version AND manifest_sha256 <> NEW.manifest_sha256)
BEGIN
  SELECT RAISE(ABORT, 'legacy reveal catalog version already has a different manifest');
END;

CREATE TRIGGER ethereum_reveal_legacy_manifest_immutable
BEFORE UPDATE ON ethereum_reveal_legacy_catalog_manifests
BEGIN
  SELECT RAISE(ABORT, 'legacy reveal catalog manifest is immutable');
END;

CREATE TRIGGER ethereum_reveal_legacy_manifest_no_delete
BEFORE DELETE ON ethereum_reveal_legacy_catalog_manifests
BEGIN
  SELECT RAISE(ABORT, 'legacy reveal catalog manifest is permanent');
END;

CREATE TRIGGER ethereum_reveal_catalog_version_legacy_conflict
BEFORE INSERT ON ethereum_reveal_catalog_versions
WHEN EXISTS (SELECT 1 FROM ethereum_reveal_legacy_catalog_manifests
  WHERE catalog_version = NEW.catalog_version AND manifest_sha256 <> NEW.manifest_sha256)
BEGIN
  SELECT RAISE(ABORT, 'reveal catalog version conflicts with a legacy effective manifest');
END;

INSERT INTO ethereum_reveal_legacy_catalog_manifests(catalog_version, manifest_sha256)
  SELECT effective_catalog_version, effective_catalog_sha256 FROM ethereum_reveal_deployments
  WHERE effective_catalog_version IS NOT NULL
  ON CONFLICT(catalog_version) DO NOTHING;

CREATE TRIGGER ethereum_reveal_legacy_manifest_activation
AFTER UPDATE OF effective_catalog_version, effective_catalog_sha256 ON ethereum_reveal_deployments
WHEN NEW.effective_package_sha256 IS NULL AND NEW.effective_catalog_version IS NOT NULL
  AND (OLD.effective_catalog_version IS NOT NEW.effective_catalog_version
    OR OLD.effective_catalog_sha256 IS NOT NEW.effective_catalog_sha256)
BEGIN
  INSERT INTO ethereum_reveal_legacy_catalog_manifests(catalog_version, manifest_sha256)
    VALUES (NEW.effective_catalog_version, NEW.effective_catalog_sha256)
    ON CONFLICT(catalog_version) DO NOTHING;
END;

WITH bundled(catalog_version, manifest_sha256, collection_blocks_sha256) AS (
  VALUES
    ('111k-v5', 'f2024f71a4d7f77718fb28f701319f2552721cb4ccd386b9e722eb38d4a14b2a', '46aec12a7415eead85caa29bb02fd0dd8559fcb4ad22129fa609d2d2d9b94b9e'),
    ('111k-v6', 'dac7b790d7d9e5f393e359591cd30cf8342fe0b7c25a7c5c10c059b883d5f0d4', '88e8b1552636e01e4d65f30eec46b2bdd12b92fe419e3e7a2d2169670aceab36'),
    ('111k-v7', 'e0bb384c8dfc500b641b5dcd9a1e9998498cef1c9b73abd9faf9d1711c723f13', '68cacd25fab25328c441f0d38b0cae4cc7b79d84f4bbcddedf8c7f8d4edf5b4f'),
    ('111k-v8', '4800adf310a8cff7308b2e8d42badea083ec794767faf19bfc03d716d9a2f665', '9a2ed0c4157445cee24d2765abb7dcb8feabf74646a06717b2b9230fde4443a3'),
    ('111k-v9', 'a7cf99fd2f9850a069ff9e69dfacdfb87249eeb0c4a8d5fcee1967da950974f1', 'c88d1d56c02ff42eae4f784be06d730e981eee2ff760bf61945010a8d1600f48'),
    ('111k-v10', '2c71c304784f9109e4c5c7297e3e97f52ffa0120f760e5fbe3622d993db456ec', '38ec921168ec70a9db0acfb453547d7f3ef7015f4b88282c09246ab00338141d'),
    ('111k-v11', 'b682c4b7eca098cb2fef989f1ba3bff378b2ba595bda75ec1a3f0d827f9d9005', '60ffe0d2caf992b53418edde4ae4e5029338eba34eb44852cd9cc6818e6b34fd'),
    ('111k-v12', '0600671d14facbed424b87554be9be7ea48b5fb5cd8e49679e83309add641973', '68499598a9f7f0c8deb349e8b603deae60cb0b84d7c921672d7bd129b6c13f3f'),
    ('111k-v13', '9b81709e87df02ea6fc6a5e30953080192d40a076806e6510236282c4cf99b37', '1c7ac6a91a86d6e3f8bab03cf9f6bc2c560aaa0a233076d9c3c47f99e76cb172'),
    ('111k-v14', '9243ac7076f86d3ff44a3e70c491401b47bce1433f9dd0d00e47f8749bab7e45', '5e0a4e25cccf1e99de8a88d8159f02f2bbb149a3cb80e04011e7f2e20c8c6872'),
    ('111k-v15', '79c10bf3ad8e46df94e461fa5c359c410f18f03aeba4bfc0f8b31583f5315e42', 'df7855e395dba662aabb017dd521ee70223faec001801d30bffb601cfd8b70fd'),
    ('111k-v16', '702fea09a576d0ffe1ee7c81a0f3e95cce36000e2e40739057788e77b0b9cdce', '419a8ef978679deb10feeb514da310cece0ee3ea57dbe81a248415215ddc1a93'),
    ('111k-v17', '96bffd214af328b4a9f0f133a259e3da3abb25d337e544a53ec1cca4c08b7e8c', '3199ddef13f0431bb12261220dba6994c56cb0db48df3d555f7ab21123d48c33'),
    ('111k-v18', '118a83f3f501bbfa93c71f59b025fea7d232b1639c34bd07311f5bc66b44cb3c', 'faaed4cb29951277da34bbbc05f59a09dbba16cbe99f571264c3e28379b5c5d4'),
    ('111k-v19', '79853e39efafa27b752f1177d0aeaee9fb807c9a3ffaa5ceca07fe9e31f65167', '54cca089595a1bee890002ebb3caedbd0d056a662915d9bc657a0daa29595276'),
    ('111k-v20', '0c6c1e16290148f9279eca8cf233140dc5bd6119c1cc5d36756a42085fa8ee12', '07715af76582365dde342d847d2f9f3503a114c2dc38d251f0d3dc220a2ee01e'),
    ('111k-v21', '2315a57417f9adae3f5c697f9d2a935f8c26e49322400a62c0cd525b35950cc6', '6720e344af132c4f05c2757b7225e1c48d4191c211f4476a609a8af7ec52f049'),
    ('111k-v22', '5a7901633a815cf310913c18f56856d83ac4fc3e3a475c85b4fb670362f0ecf9', '836b3daf96bf965c8fe815919391d8f34bc5aafce12cc79ad8255d4c3884979b')
)
INSERT INTO ethereum_reveal_catalog_versions(catalog_version, manifest_sha256, collection_blocks_sha256)
  SELECT catalog_version, manifest_sha256, collection_blocks_sha256 FROM bundled
  WHERE EXISTS (SELECT 1 FROM ethereum_reveal_deployments d
    WHERE d.catalog_version = bundled.catalog_version OR d.effective_catalog_version = bundled.catalog_version);

UPDATE ethereum_reveal_deployments AS d
SET (origin_manifest_sha256, origin_collection_blocks_sha256) = (
  SELECT manifest_sha256, collection_blocks_sha256 FROM ethereum_reveal_catalog_versions v
  WHERE v.catalog_version = d.catalog_version
)
WHERE catalog_version IN (SELECT catalog_version FROM ethereum_reveal_catalog_versions);

CREATE TRIGGER ethereum_reveal_origin_reservation
AFTER INSERT ON ethereum_reveal_deployments
WHEN NEW.origin_manifest_sha256 IS NOT NULL
BEGIN
  INSERT INTO ethereum_reveal_catalog_versions(catalog_version, manifest_sha256, collection_blocks_sha256)
    VALUES (NEW.catalog_version, NEW.origin_manifest_sha256, NEW.origin_collection_blocks_sha256)
    ON CONFLICT(catalog_version) DO NOTHING;
END;

CREATE TRIGGER ethereum_reveal_origin_required
BEFORE INSERT ON ethereum_reveal_deployments
WHEN NEW.origin_manifest_sha256 IS NULL AND EXISTS (
  SELECT 1 FROM ethereum_reveal_catalog_versions WHERE catalog_version = NEW.catalog_version)
BEGIN
  SELECT RAISE(ABORT, 'registered catalog version requires the original manifest and collection blocks');
END;

CREATE TRIGGER ethereum_reveal_origin_immutable
BEFORE UPDATE OF origin_manifest_sha256, origin_collection_blocks_sha256 ON ethereum_reveal_deployments
WHEN NEW.origin_manifest_sha256 IS NOT OLD.origin_manifest_sha256
  OR NEW.origin_collection_blocks_sha256 IS NOT OLD.origin_collection_blocks_sha256
BEGIN
  SELECT RAISE(ABORT, 'reveal origin catalog is immutable')
    WHERE OLD.origin_manifest_sha256 IS NOT NULL
      OR OLD.state <> 'provisioning' OR NEW.state <> 'provisioning'
      OR OLD.catalog_update_id IS NOT NULL OR OLD.catalog_revision <> 0
      OR OLD.provisioned_at_ms IS NOT NULL;
  INSERT INTO ethereum_reveal_catalog_versions(catalog_version, manifest_sha256, collection_blocks_sha256)
    VALUES (NEW.catalog_version, NEW.origin_manifest_sha256, NEW.origin_collection_blocks_sha256)
    ON CONFLICT(catalog_version) DO NOTHING;
END;

CREATE TRIGGER ethereum_reveal_origin_before_ready
BEFORE UPDATE OF state ON ethereum_reveal_deployments
WHEN OLD.state = 'provisioning' AND NEW.state = 'ready' AND NEW.origin_manifest_sha256 IS NULL
BEGIN
  SELECT RAISE(ABORT, 'reveal provisioning requires a pinned catalog origin');
END;

CREATE TRIGGER ethereum_reveal_package_activation_guard
BEFORE UPDATE ON ethereum_reveal_deployments
WHEN (NEW.effective_package_sha256 IS NOT OLD.effective_package_sha256
      AND (OLD.catalog_update_id IS NULL OR NEW.catalog_update_id IS NOT OLD.catalog_update_id
        OR NEW.revision <> OLD.revision + 1 OR NEW.catalog_revision <> OLD.catalog_revision + 1
        OR NEW.state <> 'active'
        OR NOT ((OLD.state = 'active' AND NEW.effective_package_sha256 IS NOT NULL)
          OR (OLD.state = 'paused' AND OLD.chain_id = 1 AND OLD.catalog_update_id GLOB 'empty-*'
            AND NEW.effective_package_sha256 IS NULL))))
  OR (OLD.effective_package_sha256 IS NOT NULL
      AND NEW.effective_package_sha256 IS OLD.effective_package_sha256
      AND NEW.catalog_revision <> OLD.catalog_revision)
BEGIN
  SELECT RAISE(ABORT, 'reveal package requires a claimed catalog activation');
END;

CREATE TRIGGER ethereum_reveal_catalog_version_activation
BEFORE UPDATE OF effective_catalog_version, effective_catalog_sha256, effective_package_sha256 ON ethereum_reveal_deployments
WHEN NEW.effective_package_sha256 IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM ethereum_reveal_catalog_versions
  WHERE catalog_version = NEW.effective_catalog_version AND manifest_sha256 = NEW.effective_catalog_sha256)
BEGIN
  SELECT RAISE(ABORT, 'reveal package activation requires a registered catalog version and manifest');
END;

CREATE TABLE ethereum_reveal_release_proofs (
  deployment_id TEXT NOT NULL REFERENCES ethereum_reveal_deployments(deployment_id),
  batch_id TEXT NOT NULL,
  package_sha256 TEXT NOT NULL,
  expected_revision INTEGER NOT NULL CHECK (expected_revision > 0),
  catalog_revision INTEGER NOT NULL CHECK (catalog_revision > 0),
  checkpoint_sha256 TEXT CHECK (length(checkpoint_sha256) = 64 AND checkpoint_sha256 NOT GLOB '*[^a-f0-9]*'),
  PRIMARY KEY (deployment_id, batch_id),
  UNIQUE (deployment_id, catalog_revision)
) STRICT;

CREATE UNIQUE INDEX ethereum_reveal_pending_proof ON ethereum_reveal_release_proofs(deployment_id)
  WHERE checkpoint_sha256 IS NULL;

CREATE TRIGGER ethereum_reveal_open_proof
AFTER UPDATE OF effective_package_sha256 ON ethereum_reveal_deployments
WHEN NEW.effective_package_sha256 IS NOT NULL AND NEW.effective_package_sha256 IS NOT OLD.effective_package_sha256
BEGIN
  INSERT INTO ethereum_reveal_release_proofs(deployment_id, batch_id, package_sha256, expected_revision, catalog_revision)
    VALUES (NEW.deployment_id, NEW.catalog_update_id, NEW.effective_package_sha256, NEW.revision - 2, NEW.catalog_revision);
END;

CREATE TRIGGER ethereum_reveal_pending_proof_guard
BEFORE UPDATE OF catalog_update_id, retired_at_ms ON ethereum_reveal_deployments
WHEN ((OLD.catalog_update_id IS NULL AND NEW.catalog_update_id IS NOT NULL)
    OR (OLD.retired_at_ms IS NULL AND NEW.retired_at_ms IS NOT NULL))
  AND EXISTS (SELECT 1 FROM ethereum_reveal_release_proofs
    WHERE deployment_id = OLD.deployment_id AND checkpoint_sha256 IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'finish verification of the previous catalog release first');
END;

CREATE TRIGGER ethereum_reveal_proof_guard
BEFORE UPDATE ON ethereum_reveal_release_proofs
WHEN OLD.deployment_id IS NOT NEW.deployment_id OR OLD.batch_id IS NOT NEW.batch_id
  OR OLD.package_sha256 IS NOT NEW.package_sha256 OR OLD.expected_revision IS NOT NEW.expected_revision
  OR OLD.catalog_revision IS NOT NEW.catalog_revision
  OR (OLD.checkpoint_sha256 IS NOT NULL AND OLD.checkpoint_sha256 IS NOT NEW.checkpoint_sha256)
  OR (OLD.checkpoint_sha256 IS NULL AND NOT EXISTS (
    SELECT 1 FROM ethereum_reveal_deployments d WHERE d.deployment_id = OLD.deployment_id
      AND d.effective_package_sha256 = OLD.package_sha256 AND d.catalog_revision = OLD.catalog_revision
      AND d.revision >= OLD.expected_revision + 3 AND d.catalog_update_id IS NULL AND d.retired_at_ms IS NULL))
BEGIN
  SELECT RAISE(ABORT, 'invalid catalog release proof transition');
END;

CREATE TRIGGER ethereum_reveal_proof_delete_guard
BEFORE DELETE ON ethereum_reveal_release_proofs
WHEN OLD.checkpoint_sha256 IS NULL OR NOT EXISTS (
  SELECT 1 FROM ethereum_reveal_deployments d WHERE d.deployment_id = OLD.deployment_id
    AND d.chain_id = 11155111 AND d.drop_id = '111k_devnet' AND d.state = 'paused'
    AND d.replacement_deployment_id IS NOT NULL AND d.catalog_update_id IS NULL
    AND d.retired_at_ms + 65000 <= CAST(unixepoch('subsec') * 1000 AS INTEGER))
BEGIN
  SELECT RAISE(ABORT, 'catalog release proof is permanent until Sepolia retirement and drain');
END;
