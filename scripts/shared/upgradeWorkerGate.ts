import assert from 'node:assert/strict';
import { PublicKey, type Connection } from '@solana/web3.js';
import { assertUpgradeRpcGenesisHash, inspectSharedProgramConfigs, UPGRADE_PROGRAM_TARGETS, type SupportedUpgradeCluster } from './upgradeConfigAudit.ts';
import { captureCoherentUpgradeGateState, type UpgradeGateState } from './upgradeGate.ts';
import { BPF_LOADER_UPGRADEABLE, sha256, type StableProgramSnapshot } from './upgradeProgramSnapshot.ts';

type Options = {
  connection: Connection;
  cluster: SupportedUpgradeCluster;
  programId: PublicKey;
  registryPath: string;
  allowRetiredDropImports?: boolean;
  minContextSlot: number;
  stage: string;
};
type Dependencies = { inspectConfigs?: typeof inspectSharedProgramConfigs };

export async function captureWorkerUpgradeGateState(options: Options, dependencies: Dependencies = {}): Promise<UpgradeGateState> {
  const { connection, cluster, registryPath, allowRetiredDropImports, stage } = options;
  const programId = new PublicKey(options.programId.toBytes());
  assert.equal(cluster, 'mainnet-beta', 'Worker upgrade gates only support mainnet');
  assert.equal(programId.toBase58(), UPGRADE_PROGRAM_TARGETS['mainnet-beta'].programId, 'Worker upgrade gate targets another program');
  let minimumSlot = options.minContextSlot;
  assert(Number.isSafeInteger(minimumSlot) && minimumSlot >= 0, 'Invalid Worker upgrade minimum context slot');
  const loader = new PublicKey(BPF_LOADER_UPGRADEABLE), programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
  assertUpgradeRpcGenesisHash({ cluster, genesisHash: await connection.getGenesisHash() });
  const advanceSlot = (slot: number, minimum: number) => {
    assert(Number.isSafeInteger(slot) && slot >= minimum, 'Worker upgrade RPC returned stale or invalid context');
    minimumSlot = slot;
  };
  const captureProgram = async (snapshotStage: string): Promise<StableProgramSnapshot> => {
    const response = await connection.getMultipleAccountsInfoAndContext([programId, programData], { commitment: 'finalized', minContextSlot: minimumSlot });
    advanceSlot(response.context.slot, minimumSlot);
    assert.equal(response.value.length, 2, 'Worker upgrade program snapshot is incomplete');
    const [program, data] = response.value;
    assert(program && program.executable === true && program.owner.equals(loader) && Buffer.isBuffer(program.data) && program.data.length === 36 && program.data.readUInt32LE(0) === 2, `Invalid program identity during ${snapshotStage}`);
    assert(new PublicKey(program.data.subarray(4, 36)).equals(programData), 'ProgramData pointer differs from its canonical PDA');
    assert(data && data.executable === false && data.owner.equals(loader) && Buffer.isBuffer(data.data) && data.data.length > 45 && data.data.length <= 10 * 1024 * 1024 && data.data.readUInt32LE(0) === 3 && data.data[12] === 1, `Invalid ProgramData header during ${snapshotStage}`);
    assert(Number.isSafeInteger(program.lamports) && program.lamports >= 0 && Number.isSafeInteger(data.lamports) && data.lamports >= 0, 'Invalid Worker upgrade account balance');
    const authority = new PublicKey(data.data.subarray(13, 45));
    assert(!authority.equals(PublicKey.default), 'ProgramData has no usable upgrade authority');
    const lastDeploySlot = Number(data.data.readBigUInt64LE(4));
    assert(Number.isSafeInteger(lastDeploySlot) && lastDeploySlot >= 0 && lastDeploySlot <= response.context.slot, 'ProgramData deployment slot is invalid or ahead of its snapshot');
    const image = Buffer.from(data.data.subarray(45));
    return { show: { programId: programId.toBase58(), owner: BPF_LOADER_UPGRADEABLE, programdataAddress: programData.toBase58(), authority: authority.toBase58(), lastDeploySlot, dataLen: image.length, lamports: data.lamports }, image, imageSha256: sha256(image) };
  };
  const inspect = dependencies.inspectConfigs ?? inspectSharedProgramConfigs;
  const result = await captureCoherentUpgradeGateState({ stage, minContextSlot: minimumSlot, captureProgram,
    inspectConfigs: async (minContextSlot) => {
      const requiredSlot = Math.max(minimumSlot, minContextSlot);
      const audit = await inspect({ connection, cluster, programId, registryPath, allowRetiredDropImports, minContextSlot: requiredSlot });
      advanceSlot(audit.slot, requiredSlot);
      return audit;
    },
  });
  return { ...result, minContextSlot: minimumSlot };
}
