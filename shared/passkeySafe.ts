import { concatHex, encodeFunctionData, encodePacked, getAddress, getContractAddress, hashTypedData, isAddress, keccak256, padHex, parseAbi, toHex, zeroAddress, type Address, type Hex } from 'viem';
import { TAROT_MAX_CARDS, TAROT_RECEIPT_OFFSET } from './ethereum/tarot.js';

export const PASSKEY_SAFE_PROFILE = 'sepolia-safe-1.4.1-webauthn-0.2.1-v1';
const PASSKEY_SAFE_CHAIN_ID = 11155111;
export type PasskeyChainId = 1 | 11155111;
export type PasskeySafeProfile = typeof PASSKEY_SAFE_PROFILE | 'mainnet-safe-1.4.1-webauthn-0.2.1-v1';
export function passkeyNetwork(chainId: PasskeyChainId): 'eip155:1' | 'eip155:11155111' {
  if (chainId !== 1 && chainId !== 11155111) throw new Error('Unsupported passkey network.');
  return chainId === 1 ? 'eip155:1' : 'eip155:11155111';
}
export function passkeyProfile(chainId: PasskeyChainId): PasskeySafeProfile {
  passkeyNetwork(chainId);
  return chainId === 1 ? 'mainnet-safe-1.4.1-webauthn-0.2.1-v1' : PASSKEY_SAFE_PROFILE;
}
export const PASSKEY_SAFE_CONTRACTS = {
  factory: '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67',
  singleton: '0x41675C099F32341bf84BFc5382aF534df5C7461a',
  fallback: '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99',
  batch: '0x9641d764fc13c8B624c04430C7356C1C7C8102e2',
  simulationAccessor: '0x3d4BA2E0884aa488718476ca2FB8Efc291A46199',
  signerFactory: '0x1d31F259eE307358a26dFb23EB365939E8641195',
  verifier: '0xc2b78104907F722DABAc4C69f826a522B2754De4',
} as const;
export function passkeyContracts(chainId: PasskeyChainId) {
  passkeyNetwork(chainId);
  return PASSKEY_SAFE_CONTRACTS;
}
export type PasskeySafeKey = {x: string; y: string};
export type PasskeySafeClaim = {contractAddress: string; tokenId: number; codeHash: string; requestId?:string};
export type PasskeySafeWallet = {profile: PasskeySafeProfile; address: Address; signer: Address;
  status: 'undeployed' | 'pending' | 'recovery-required' | 'ready' | 'failed'; transactionHash: Hex | null; error?: string};
export type PasskeySafeTransfer = {safeAddress: Address; tokenId: number; collection: Address; recipient: Address; hash: Hex; nonce: string; intentId?: string};
export type PasskeyOutstandingApproval = Pick<PasskeySafeTransfer,'hash'|'collection'|'tokenId'|'recipient'|'nonce'>;
export type PasskeyApprovalReview = { nonce: string; digest: string };

export function passkeyApprovalDigest(wallet: string, nonce: string, hashes: readonly string[], chainId: PasskeyChainId = PASSKEY_SAFE_CHAIN_ID): Hex | null {
  passkeyNetwork(chainId);
  if (!hashes.length) return null;
  const sorted = hashes.map(hash => hash.toLowerCase() as Hex).sort();
  return keccak256(encodePacked(['uint256','address','uint256','bytes32'],
    [BigInt(chainId), getAddress(wallet), BigInt(nonce), keccak256(concatHex(sorted))]));
}

export function passkeySequenceReviewDigest(wallet: string, nonce: string, approvals: readonly PasskeyOutstandingApproval[], chainId: PasskeyChainId = PASSKEY_SAFE_CHAIN_ID) {
  const entries = approvals.map(approval => keccak256(encodePacked(
    ['bytes32','uint256','address','uint256','address'],
    [approval.hash, BigInt(approval.nonce), approval.collection, BigInt(approval.tokenId), approval.recipient],
  )));
  return passkeyApprovalDigest(wallet, nonce, entries, chainId);
}

export type PasskeySafeTransferStatus = {hash: Hex; status: 'pending' | 'recovery-required' | 'confirmed' | 'failed'; transactionHash: Hex | null;
  error?: string; approvalOutstanding?: true; safeNonceConsumed?: true};
export type PasskeySafeAssertion = {response: {clientDataJSON: string; signature: string; authenticatorData: string}};

export const passkeySafeAbi = parseAbi([
  'function setup(address[] owners,uint256 threshold,address to,bytes data,address fallbackHandler,address paymentToken,uint256 payment,address paymentReceiver)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function nonce() view returns (uint256)',
  'function masterCopy() view returns (address)',
  'function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures) payable returns (bool)',
  'function getTransactionHash(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 nonce) view returns (bytes32)',
  'function getSigner(uint256 x,uint256 y,uint176 verifiers) view returns (address)',
  'function createSigner(uint256 x,uint256 y,uint176 verifiers) returns (address)',
  'function createProxyWithNonce(address singleton,bytes initializer,uint256 saltNonce) returns (address)',
  'function multiSend(bytes transactions)',
  'function simulate(address targetContract,bytes calldataPayload) returns (bytes response)',
  'function safeTransferFrom(address from,address to,uint256 tokenId)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function supportsInterface(bytes4 interfaceId) view returns (bool)',
  'function onERC721Received(address operator,address from,uint256 tokenId,bytes data) returns (bytes4)',
]);

export function isPasskeySafeNft(tokenId: number): boolean {
  const id = tokenId > TAROT_RECEIPT_OFFSET ? tokenId - TAROT_RECEIPT_OFFSET : tokenId;
  return Number.isSafeInteger(id) && id >= 1 && id <= TAROT_MAX_CARDS;
}

export function passkeySafeSignerArgs(key: PasskeySafeKey, chainId: PasskeyChainId = PASSKEY_SAFE_CHAIN_ID) {
  if (!/^0x[0-9a-f]{64}$/i.test(key.x) || !/^0x[0-9a-f]{64}$/i.test(key.y)) throw new Error('Invalid passkey public key.');
  return [BigInt(key.x), BigInt(key.y), BigInt(passkeyContracts(chainId).verifier)] as const;
}

export function passkeySafeDeployment(key: PasskeySafeKey, signer: Address, chainId: PasskeyChainId = PASSKEY_SAFE_CHAIN_ID) {
  const c = passkeyContracts(chainId);
  const initializer = encodeFunctionData({abi: passkeySafeAbi, functionName: 'setup',
    args: [[signer], 1n, zeroAddress, '0x', c.fallback, zeroAddress, 0n, zeroAddress]});
  const salt = keccak256(concatHex([keccak256(initializer), padHex('0x00')]));
  const address = getContractAddress({opcode: 'CREATE2', from: c.factory, salt,
    bytecodeHash: '0x76733d705f71b79841c0ee960a0ca880f779cde7ef446c989e6d23efc0a4adfb'});
  const signerData = encodeFunctionData({abi: passkeySafeAbi, functionName: 'createSigner', args: passkeySafeSignerArgs(key, chainId)});
  const proxyData = encodeFunctionData({abi: passkeySafeAbi, functionName: 'createProxyWithNonce', args: [c.singleton, initializer, 0n]});
  const batchCall = (to: Address, data: Hex) => encodePacked(['uint8','address','uint256','uint256','bytes'],
    [0, to, 0n, BigInt((data.length - 2) / 2), data]);
  const data = encodeFunctionData({abi: passkeySafeAbi, functionName: 'multiSend', args: [concatHex([
    batchCall(c.signerFactory, signerData), batchCall(c.factory, proxyData),
  ])]});
  return {address, signer, data, to: c.batch, initializer, saltNonce: '0'};
}

const safeTypes = {SafeTx: [
  {name: 'to', type: 'address'}, {name: 'value', type: 'uint256'}, {name: 'data', type: 'bytes'},
  {name: 'operation', type: 'uint8'}, {name: 'safeTxGas', type: 'uint256'}, {name: 'baseGas', type: 'uint256'},
  {name: 'gasPrice', type: 'uint256'}, {name: 'gasToken', type: 'address'}, {name: 'refundReceiver', type: 'address'}, {name: 'nonce', type: 'uint256'},
]} as const;

export function passkeySafeTransfer(safeAddress: Address, collection: Address, tokenId: number, recipientInput: string, nonce: string, intentId?: string, chainId: PasskeyChainId = PASSKEY_SAFE_CHAIN_ID) {
  passkeyNetwork(chainId);
  if (!isPasskeySafeNft(tokenId) || !isAddress(recipientInput) || !/^(?:0|[1-9][0-9]{0,76})$/.test(nonce)) throw new Error('Invalid NFT transfer.');
  const recipient = getAddress(recipientInput);
  if (recipient === zeroAddress || recipient === getAddress(safeAddress) || recipient === getAddress(collection)) throw new Error('Invalid NFT recipient.');
  const call = encodeFunctionData({abi: passkeySafeAbi, functionName: 'safeTransferFrom', args: [safeAddress, recipient, BigInt(tokenId)]});
  if (intentId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(intentId)) {
    throw new Error('Invalid transfer preparation ID.');
  }
  // Solidity ignores trailing calldata for this three-argument function. The Safe signature commits to it.
  const data = intentId === undefined ? call : concatHex([call, keccak256(toHex(intentId))]);
  const args = [collection, 0n, data, 0, 0n, 0n, 0n, zeroAddress, zeroAddress] as const;
  const hash = hashTypedData({domain: {chainId, verifyingContract: safeAddress}, types: safeTypes, primaryType: 'SafeTx',
    message: {to: collection, value: 0n, data, operation: 0, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: zeroAddress,
      refundReceiver: zeroAddress, nonce: BigInt(nonce)}});
  const transfer: PasskeySafeTransfer = {safeAddress, collection, tokenId, recipient, hash, nonce, ...(intentId === undefined ? {} : { intentId })};
  return {transfer, args};
}

export function safeContractSignature(owner: Address, signature: Hex): Hex {
  return concatHex([padHex(owner), padHex(toHex(65)), '0x00', padHex(toHex((signature.length - 2) / 2)), signature]);
}
