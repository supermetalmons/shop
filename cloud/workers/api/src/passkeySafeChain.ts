import { Buffer } from 'node:buffer';
import { p256 } from '@noble/curves/nist.js';
import { concatHex, createPublicClient, custom, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, hexToBytes, keccak256, sha256,
  multicall3Abi, parseAbiItem, parseAbiParameters, toHex, zeroAddress, type Address, type Hex, type TransactionReceipt } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet, sepolia } from 'viem/chains';
import { passkeyContracts, isPasskeySafeNft, passkeySafeAbi, passkeySafeDeployment, passkeySafeSignerArgs,
  passkeySafeTransfer, safeContractSignature, type PasskeyChainId, type PasskeySafeAssertion, type PasskeySafeClaim, type PasskeySafeKey, type PasskeySafeTransfer } from '../../../../shared/passkeySafe.js';
import { TAROT_MAX_CARDS, TAROT_RECEIPT_OFFSET } from '../../../../shared/ethereum/tarot.js';
import { EthereumApiError } from './ethereumError.js';
import { checkPaidFailure, PASSKEY_RECIPIENT_REJECTED, PASSKEY_SPONSOR_NOT_CONFIGURED } from './passkeySponsorRpc.js';
import { tarotClaimRelayerName } from './tarotClaimRelayer.js';
import { createEthereumProviderAttempt } from './ethereumProvider.js';
import { ethereumRpc } from './ethereumRuntime.js';
import { requireClaimSigningAllowed, requireTarotCodeHash, requireUnclaimedTarotMint, tarotConfig, tarotSigner, tarotState, type TarotContext } from './tarotClaimSupport.js';

export type SafeDeployment = ReturnType<typeof passkeySafeDeployment>;
export type SafeCall = {to: Address; data: Hex};
type QuoteInput = {kind:'deploy'; call:SafeCall} | {kind:'transfer'; transfer:PasskeySafeTransfer};
export const SAFE_MAXIMUM_FEE = 2_000_000_000_000_000n;
export const SAFE_DAY_BUDGET = 20_000_000_000_000_000n;
const MAXIMUM_GAS = {deploy: 3_000_000n, transfer: 1_200_000n};
// The accessor measures the inner NFT call. Reserve intrinsic gas and WebAuthn Safe execution separately.
const PASSKEY_EXECUTION_GAS_ALLOWANCE = 575_000n;
const MINIMUM_TIP = 100_000_000n;
const MAXIMUM_TIP = 2_000_000_000n;
const RETIRED_RELIC_SIGNER = '0x43c829cbb3648cc5eb8ebaa15fb7cfab21ecc2ea';
const RECEIVER_SELECTOR = '0x150b7a02';
const FALLBACK_SLOT = keccak256(toHex('fallback_manager.handler.address'));
const TRANSFER_TOPIC = keccak256(toHex('Transfer(address,address,uint256)'));
const EXECUTED_TOPIC = keccak256(toHex('ExecutionSuccess(bytes32,uint256)'));
const EXECUTION_SUCCESS = parseAbiItem('event ExecutionSuccess(bytes32 indexed txHash,uint256 payment)');
const accessorAbi = [parseAbiItem('function simulate(address to,uint256 value,bytes data,uint8 operation) returns (uint256 estimate,bool success,bytes returnData)')] as const;
const byteSignatures = parseAbiParameters('bytes,string,uint256,uint256');

function unavailable(): never { throw new EthereumApiError('unavailable', 'Passkey wallet service is temporarily unavailable.'); }
function invalid(message: string): never { throw new EthereumApiError('failed-precondition', message); }

export function passkeySponsorPolicy(env: Env, chainId: PasskeyChainId) {
  const positive = (value: string | undefined, fallback: bigint, maximum: bigint) => {
    if (value !== undefined && !/^[1-9][0-9]*$/.test(value)) return unavailable();
    const result = value === undefined ? fallback : BigInt(value);
    if (result > maximum) return unavailable();
    return result;
  };
  return chainId === 1 ? {
    maximumFee: positive(env.ETHEREUM_MAINNET_PASSKEY_MAX_FEE_WEI, SAFE_MAXIMUM_FEE, BigInt(Number.MAX_SAFE_INTEGER)),
    dayBudget: positive(env.ETHEREUM_MAINNET_PASSKEY_DAILY_BUDGET_WEI, SAFE_DAY_BUDGET, 10n ** 18n),
  } : {maximumFee: SAFE_MAXIMUM_FEE, dayBudget: SAFE_DAY_BUDGET};
}

export function passkeySponsorFees(kind: keyof typeof MAXIMUM_GAS, estimate: bigint, nextBase: bigint | undefined, reward: bigint, maximumFee = SAFE_MAXIMUM_FEE) {
  const padded = (estimate * 12n + 9n) / 10n;
  if (estimate <= 0n || nextBase === undefined || nextBase < 0n) return unavailable();
  if (padded > MAXIMUM_GAS[kind]) throw new EthereumApiError('resource-exhausted', 'Wallet sponsorship is temporarily unavailable.');
  const gas = kind === 'transfer' ? MAXIMUM_GAS.transfer : padded;
  const availableTip = maximumFee / gas - 2n * nextBase;
  if (availableTip < MINIMUM_TIP) throw new EthereumApiError('resource-exhausted', 'Wallet sponsorship is temporarily unavailable.');
  const suggestedTip = reward < MINIMUM_TIP ? MINIMUM_TIP : reward > MAXIMUM_TIP ? MAXIMUM_TIP : reward;
  const tip = suggestedTip < availableTip ? suggestedTip : availableTip;
  const maxFeePerGas = 2n * nextBase + tip;
  return {gas, tip, maxFeePerGas, fee: gas * maxFeePerGas};
}

export function encodePasskeySafeSignature(owner: Address, key: PasskeySafeKey, hash: Hex, assertion: PasskeySafeAssertion): Hex {
  const response = assertion.response;
  const clientData = Buffer.from(response.clientDataJSON, 'base64url').toString('utf8');
  const expected = Buffer.from(hexToBytes(hash)).toString('base64url');
  const prefix = `{"type":"webauthn.get","challenge":"${expected}",`;
  const authData = Buffer.from(response.authenticatorData, 'base64url');
  if (!clientData.startsWith(prefix) || !clientData.endsWith('}') || authData.length < 37 ||
    (authData[32] & 5) !== 5 || clientData.length > 4096 || authData.length > 2048) return invalid('Invalid passkey approval.');
  let signature;
  try {
    const parsed = p256.Signature.fromBytes(Buffer.from(response.signature, 'base64url'), 'der');
    signature = parsed.hasHighS() ? new p256.Signature(parsed.r, p256.Point.Fn.neg(parsed.s)) : parsed;
    const digest = sha256(concatHex([toHex(authData),sha256(toHex(clientData))]));
    const publicKey = concatHex(['0x04',key.x as Hex,key.y as Hex]);
    if (!p256.verify(signature.toBytes(), hexToBytes(digest), hexToBytes(publicKey), { prehash: false })) return invalid('Invalid passkey signature.');
  }
  catch { return invalid('Invalid passkey signature.'); }
  const encoded = encodeAbiParameters(byteSignatures,
    [toHex(authData), clientData.slice(prefix.length, -1), signature.r, signature.s]);
  return safeContractSignature(owner, encoded);
}

export function safeTransferReceiptMatches(receipt: Pick<TransactionReceipt, 'logs'>, transfer: ReturnType<typeof passkeySafeTransfer>['transfer']) {
  const {hash, collection, safeAddress, tokenId, recipient} = transfer;
  return receipt.logs.some(log => log.address.toLowerCase() === collection.toLowerCase() && log.topics.length === 4 &&
    log.topics[0] === TRANSFER_TOPIC && BigInt(log.topics[1]!) === BigInt(safeAddress) &&
    BigInt(log.topics[2]!) === BigInt(recipient) && BigInt(log.topics[3]!) === BigInt(tokenId)) &&
    receipt.logs.some(log => log.address.toLowerCase() === safeAddress.toLowerCase() && log.topics[0] === EXECUTED_TOPIC &&
      log.topics.length === 2 && log.topics[1]?.toLowerCase() === hash && log.data === toHex(0n, {size: 32}));
}

function sponsorAccount(env: Env, chainId: PasskeyChainId) {
  const secret = (chainId === 1 ? env.ETHEREUM_TAROT_MAINNET_RELAYER_SECRET : env.PASSKEY_SAFE_SEPOLIA_SPONSOR_SECRET)?.trim().replace(/^0x/, '').toLowerCase();
  const otherSecrets = chainId === 1
    ? [env.ETHEREUM_TAROT_MAINNET_SIGNER_SECRET, env.ETHEREUM_DMX_MAINNET_ALLOCATOR_SECRET, env.ETHEREUM_111K_SIGNER_SECRET]
    : [env.ETHEREUM_TAROT_SEPOLIA_RELAYER_SECRET, env.ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET,
      env.ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET, env.ETHEREUM_PRE111K_SEPOLIA_SIGNER_SECRET];
  if (secret && /^[0-9a-f]{64}$/.test(secret) && !otherSecrets.some(value => value?.trim().replace(/^0x/, '').toLowerCase() === secret)) {
    try {
      const account = privateKeyToAccount(`0x${secret}`);
      if (chainId !== 1 || account.address.toLowerCase() !== RETIRED_RELIC_SIGNER) return account;
    } catch {}
  }
  throw new EthereumApiError('unavailable', PASSKEY_SPONSOR_NOT_CONFIGURED);
}

export function createPasskeySafeChain(env: Env, signal = AbortSignal.timeout(25_000), chainId: PasskeyChainId = 11155111) {
  const config = tarotConfig(env, chainId === 11155111);
  if (config.chainId !== chainId) return unavailable();
  const contracts = passkeyContracts(chainId);
  const network = `eip155:${chainId}`;
  const chain = chainId === 1 ? mainnet : sepolia;
  const enabled = () => (chainId === 1 ? env.ETHEREUM_MAINNET_PASSKEYS_ENABLED : env.ETHEREUM_SEPOLIA_PASSKEYS_ENABLED) === 'true';
  function collection(address = config.contractAddress) {
    if (!address || getAddress(address) === zeroAddress) return unavailable();
    return getAddress(address);
  }
  const read: TarotContext = {env, config: {...config, enabled: true}, nowMs: Date.now(), signal, fetch, providerLane: 'background'};
  const client = createPublicClient({chain, cacheTime: 0, transport: custom({
    request: ({method, params}) => ethereumRpc(read, method, Array.isArray(params) ? params : []),
  }, {retryCount: 0})});
  async function deployment(key: PasskeySafeKey) {
    const signer = await client.readContract({address: contracts.signerFactory, abi: passkeySafeAbi,
      functionName: 'getSigner', args: passkeySafeSignerArgs(key, chainId)});
    if (signer === zeroAddress) return unavailable();
    return passkeySafeDeployment(key, signer, chainId);
  }
  async function snapshot<T>(run: (block: bigint, hash: Hex) => Promise<T>, blockTag: 'latest' | 'finalized' = 'latest') {
    const tip = await client.getBlock({blockTag, includeTransactions: false});
    const result = await run(tip.number, tip.hash);
    const canonical = await client.getBlock({blockNumber: tip.number, includeTransactions: false});
    if (canonical.hash !== tip.hash) return unavailable();
    return result;
  }
  async function deployedAt(plan: SafeDeployment, blockNumber: bigint, nft = config.contractAddress ? collection() : plan.address) {
    const code = await client.getCode({address: plan.address, blockNumber});
    if (!code || code === '0x') return false;
    const args = {address: plan.address, abi: passkeySafeAbi, blockNumber};
    const [singleton, threshold, owners, fallback, signerCode, receiver] = await Promise.all([
      client.readContract({...args, functionName: 'masterCopy'}), client.readContract({...args, functionName: 'getThreshold'}),
      client.readContract({...args, functionName: 'getOwners'}), client.getStorageAt({address: plan.address, slot: FALLBACK_SLOT, blockNumber}),
      client.getCode({address: plan.signer, blockNumber}), client.call({account: nft, to: plan.address, blockNumber,
        data: encodeFunctionData({abi: passkeySafeAbi, functionName: 'onERC721Received', args: [nft, zeroAddress, 1n, '0x']})}),
    ]);
    if (singleton !== contracts.singleton || threshold !== 1n || owners.length !== 1 || owners[0] !== plan.signer ||
      !fallback || BigInt(fallback) !== BigInt(contracts.fallback) || !signerCode || signerCode === '0x' ||
      !receiver.data || decodeFunctionResult({abi: passkeySafeAbi, functionName: 'onERC721Received', data: receiver.data}) !== RECEIVER_SELECTOR) {
      return invalid('The Safe configuration could not be verified.');
    }
    return true;
  }
  async function ownershipAt(address: Address, ids: number[], blockNumber: bigint, nft: Address) {
    if (ids.length > 64 || ids.some(id => !isPasskeySafeNft(id))) return invalid('Invalid passkey wallet inventory request.');
    if (!ids.length) return [];
    const results = await client.readContract({abi: multicall3Abi, address: chain.contracts.multicall3.address,
      functionName: 'aggregate3', blockNumber, args: [ids.map(id => ({target: nft, allowFailure: true,
        callData: encodeFunctionData({abi: passkeySafeAbi, functionName: 'ownerOf', args: [BigInt(id)]})}))]});
    return ids.filter((_, i) => results[i].success && decodeFunctionResult({abi: passkeySafeAbi, functionName: 'ownerOf', data: results[i].returnData}) === address);
  }
  async function prepareTransfer(plan: SafeDeployment, tokenId: number, recipient: string, nft: Address, intentId?: string) {
    return snapshot(async blockNumber => {
      const [exists, owned] = await Promise.all([deployedAt(plan, blockNumber, nft), ownershipAt(plan.address, [tokenId], blockNumber, nft)]);
      if (!exists || !owned.length) return invalid('The passkey wallet does not own this NFT.');
      const nonce = await client.readContract({address: plan.address, abi: passkeySafeAbi, functionName: 'nonce', blockNumber});
      const result = passkeySafeTransfer(plan.address, nft, tokenId, recipient, nonce.toString(), intentId, chainId);
      const onchainHash = await client.readContract({address: plan.address, abi: passkeySafeAbi, functionName: 'getTransactionHash',
        args: [...result.args, nonce], blockNumber});
      if (onchainHash !== result.transfer.hash) return unavailable();
      return result;
    });
  }
  async function estimate(input: QuoteInput, sender: Address) {
    if (input.kind === 'deploy') return client.estimateGas({...input.call, account:sender});
    const t = input.transfer;
    const {args} = passkeySafeTransfer(t.safeAddress, t.collection, t.tokenId, t.recipient, t.nonce, t.intentId, chainId);
    const payload = encodeFunctionData({abi: accessorAbi, functionName: 'simulate', args: [t.collection, 0n, args[2], 0]});
    const {result} = await client.simulateContract({account: sender, address: t.safeAddress, abi: passkeySafeAbi,
      functionName: 'simulate', args: [contracts.simulationAccessor, payload]});
    const [gas, success] = decodeFunctionResult({abi: accessorAbi, functionName: 'simulate', data: result});
    if (gas <= 0n) return unavailable();
    if (!success) return invalid(PASSKEY_RECIPIENT_REJECTED);
    return gas + PASSKEY_EXECUTION_GAS_ALLOWANCE;
  }
  async function approvalNonceAt(wallet: Address, blockNumber: bigint) {
    const response = await client.call({to:wallet, data:encodeFunctionData({abi:passkeySafeAbi,functionName:'nonce'}), blockNumber});
    if (response.data && response.data !== '0x') {
      return decodeFunctionResult({abi:passkeySafeAbi, functionName:'nonce', data:response.data});
    }
    const code = await client.getCode({address:wallet, blockNumber});
    if (code && code !== '0x') return unavailable();
    return 0n;
  }
  async function approvalExecution(transfer: ReturnType<typeof passkeySafeTransfer>['transfer'], blockNumber: bigint) {
    const block = await client.getBlock({blockNumber, includeTransactions:false});
    const logs = await client.getLogs({address:transfer.safeAddress, event:EXECUTION_SUCCESS, args:{txHash:transfer.hash}, blockHash:block.hash, strict:true});
    let hash: Hex | null = null;
    if (logs.length) {
      const [log] = logs;
      if (logs.length !== 1 || log.removed || log.blockHash !== block.hash || log.blockNumber !== blockNumber ||
        getAddress(log.address) !== transfer.safeAddress) return unavailable();
      const receipt = await client.getTransactionReceipt({hash:log.transactionHash});
      if (receipt.transactionHash !== log.transactionHash || receipt.blockHash !== block.hash || receipt.blockNumber !== blockNumber ||
        receipt.status !== 'success' || !safeTransferReceiptMatches(receipt, transfer)) return unavailable();
      hash = receipt.transactionHash;
    }
    if ((await client.getBlock({blockNumber, includeTransactions:false})).hash !== block.hash) return unavailable();
    return {hash, blockHash:block.hash};
  }
  const currentNonce = (plan: SafeDeployment) => snapshot(blockNumber =>
    client.readContract({address: plan.address, abi: passkeySafeAbi, functionName: 'nonce', blockNumber}));
  const deployed = (plan: SafeDeployment) => snapshot(block => deployedAt(plan, block), 'finalized');
  const ownership = (address: Address, ids: number[], nft: Address) => snapshot(block => ownershipAt(address, ids, block, nft));
  async function requireClaim(address: Address, nft: Address, id: number) {
    if (!isPasskeySafeNft(id)) return invalid('Invalid passkey wallet inventory request.');
    const cardId = id > TAROT_RECEIPT_OFFSET ? id - TAROT_RECEIPT_OFFSET : id;
    const contractAddress = nft.toLowerCase();
    const claim = await env.OPS_DB.prepare(`SELECT request_id,finalized FROM passkey_nfc_claims WHERE network=?
      AND collection=? AND wallet=? AND token_id=?`).bind(network, contractAddress, address.toLowerCase(), cardId).first<{request_id: string; finalized: number}>();
    if (claim?.finalized === 1) return;
    const proof = claim && await env.TAROT_CLAIM_RELAYER.getByName(tarotClaimRelayerName(chainId)).status({
      chainId, contractAddress, tokenId: cardId, requestId: claim.request_id, indexedWallet:address.toLowerCase() });
    if (!proof || (proof.state !== 'confirmed' && !proof.indexedMintFinalized) ||
      proof.requestId !== claim?.request_id || proof.recipient.toLowerCase() !== address.toLowerCase()) {
      return invalid('This NFT is not a recorded NFC claim for this wallet.');
    }
  }
  return {client, chainId, collection, deployment, deployed, deployedAt, ownership, currentNonce, approvalNonceAt, approvalExecution, prepareTransfer, requireClaim,
    async requireReservation(claim:PasskeySafeClaim, wallet:Address) {
      if (!claim.requestId || !await env.TAROT_CLAIM_RELAYER.getByName(tarotClaimRelayerName(chainId)).passkeyReservation({
        chainId, contractAddress:collection().toLowerCase(), tokenId:claim.tokenId,
        recipient:wallet.toLowerCase(), requestId:claim.requestId, codeHash:claim.codeHash,
      })) return invalid('This NFC claim is unavailable.');
    },
    async eligibility(claim: PasskeySafeClaim) {
      if (!config.enabled && claim.contractAddress.toLowerCase() === config.contractAddress) return unavailable();
      if (!config.enabled || claim.contractAddress.toLowerCase() !== collection().toLowerCase() ||
        !Number.isInteger(claim.tokenId) || claim.tokenId < 1 || claim.tokenId > TAROT_MAX_CARDS) return invalid('This NFC claim is unavailable.');
      await requireTarotCodeHash(read, claim.tokenId, claim.codeHash);
      await requireClaimSigningAllowed(read, claim.tokenId);
      const state = await tarotState(read, claim.tokenId);
      await requireUnclaimedTarotMint(read, claim.tokenId, state.claimed, true);
      if (state.mintingPaused || state.signer !== tarotSigner(read)?.address) return unavailable();
      checkPaidFailure(await env.TAROT_CLAIM_RELAYER.getByName(tarotClaimRelayerName(chainId)).status({
        chainId, contractAddress:collection().toLowerCase(), tokenId:claim.tokenId,
      }));
    },
    async quote(input: QuoteInput) {
      if (!enabled()) return unavailable();
      const account = sponsorAccount(env, chainId);
      const [gasEstimate, history, accountState, pending, finalized] = await Promise.all([
        estimate(input, account.address), client.getFeeHistory({blockCount: 3, rewardPercentiles: [50]}),
        snapshot(async (blockNumber, blockHash) => {
          const [balance, latest] = await Promise.all([
            client.getBalance({address: account.address, blockHash, requireCanonical:true}),
            client.getTransactionCount({address: account.address, blockHash, requireCanonical:true}),
          ]);
          return {balance, latest, blockNumber};
        }),
        client.getTransactionCount({address: account.address, blockTag: 'pending'}),
        snapshot(async (blockNumber, blockHash) => ({blockNumber, nonce: await client.getTransactionCount({address: account.address, blockHash, requireCanonical:true})}), 'finalized'),
      ]);
      const {balance, latest} = accountState;
      if (finalized.blockNumber > accountState.blockNumber || finalized.nonce > latest) return unavailable();
      const {gas, tip, maxFeePerGas, fee} = passkeySponsorFees(input.kind, gasEstimate, history.baseFeePerGas.at(-1), history.reward?.at(-1)?.[0] ?? 0n,
        passkeySponsorPolicy(env, chainId).maximumFee);
      if (fee > balance) throw new EthereumApiError('resource-exhausted', 'Wallet sponsorship is temporarily unavailable.');
      return {sender: account.address, latest, pending, fee, balance, searchFrom: Number(finalized.blockNumber), gas, maxFeePerGas, maxPriorityFeePerGas:tip,
        sign: (nonce: number, call: SafeCall) => {
          if (chainId === 1 || !enabled()) return unavailable();
          return account.signTransaction({...call, chainId, type:'eip1559', gas, maxFeePerGas, maxPriorityFeePerGas:tip, nonce, value:0n});
        }};
    },
    async broadcast(raw: Hex) {
      if (!enabled()) return;
      const attempt = createEthereumProviderAttempt(env, chainId, 'alchemy', signal, {lane: 'background', allowTransactionSubmission: true});
      try {
        const response = await attempt.request({jsonrpc:'2.0', id:1, method:'eth_sendRawTransaction', params:[raw]}) as {result?: string; error?: {message?: string}};
        if (response?.result !== keccak256(raw) && !/\b(already known|known transaction)\b/i.test(response?.error?.message ?? '')) return unavailable();
      } finally { attempt.cancel(); await attempt.drain(); }
    },
  };
}
