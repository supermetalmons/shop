import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.ts';
import { DMX_CLAIM_FENCE, DMX_CLAIM_FENCE_IDS } from '../../../../shared/ethereum/dmxSepoliaClaimFence.ts';
import { dmxAllocationOrderId, type DmxStripeAllocationInput } from '../src/dmxStripeAllocation.ts';
import { readDmxStripeAllocationPreview } from '../src/dmxStripeAllocationPreview.ts';

const controller = `0x${'22'.repeat(20)}`;
const blockHash = `0x${'33'.repeat(32)}`;
const otherHash = `0x${'44'.repeat(32)}`;
const input: DmxStripeAllocationInput = { chainId: 11155111, collectionAddress: DMX_CLAIM_FENCE.collection,
  controllerAddress: controller, sessionId: 'cs_test_preview_order', quantity: 2 };
const orderId = dmxAllocationOrderId(input);
const cardIds = DMX_CLAIM_FENCE_IDS.slice(0, 2);
type RpcCall = { id: number; method: string; params: unknown[] };

function fixture() {
  const state = { cards: [...cardIds], mapping: orderId, collection: input.collectionAddress,
    canonicalHash: blockHash, chainId: '0xaa36a7' };
  const calls: RpcCall[] = [];
  const providerFetch: typeof fetch = async (_url, init) => {
    const payload = JSON.parse(String(init?.body)) as RpcCall | RpcCall[];
    const respond = (call: RpcCall) => {
      calls.push(call);
      let result: unknown;
      if (call.method === 'eth_chainId') result = state.chainId;
      else if (call.method === 'eth_getBlockByNumber') {
        assert.ok(call.params[0] === 'latest' || call.params[0] === '0x64');
        result = { number: '0x64', hash: call.params[0] === 'latest' ? blockHash : state.canonicalHash };
      } else if (call.method === 'eth_call') {
        const transaction = call.params[0] as { to: string; data: string };
        assert.equal(transaction.to, controller);
        assert.deepEqual(call.params[1], { blockHash, requireCanonical: true });
        if (transaction.data === encodeCall('collection()', [], [])) result = encodeAbi(['address'], [state.collection]);
        else if (transaction.data === encodeCall('allocatedCards(bytes32)', ['bytes32'], [orderId])) {
          result = encodeAbi(['uint256[]'], [state.cards]);
        } else {
          assert.ok(state.cards.some(id => transaction.data === encodeCall('allocationOrderOf(uint256)', ['uint256'], [id])));
          result = encodeAbi(['bytes32'], [state.mapping]);
        }
      } else assert.fail(`Preview must not call ${call.method}`);
      return { jsonrpc: '2.0', id: call.id, result };
    };
    return Response.json(Array.isArray(payload) ? payload.map(respond) : respond(payload));
  };
  const read = () => readDmxStripeAllocationPreview({ ALCHEMY_MI_NOTE_API_KEY: 'preview-test' }, input,
    new AbortController().signal, providerFetch);
  return { state, calls, read, providerFetch };
}

test('preview reads mined allocation from one canonical block without signing or finality-dependent activation', async () => {
  const f = fixture();
  assert.deepEqual(await f.read(), cardIds);
  assert.ok(f.calls.every(call => ['eth_chainId', 'eth_getBlockByNumber', 'eth_call'].includes(call.method)));
  assert.ok(!f.calls.some(call => call.params.includes('finalized')));
  assert.equal(f.calls.filter(call => call.method === 'eth_getBlockByNumber').length, 2);
});

test('each preview rereads current allocation, including removal and different cards after a reorg', async () => {
  const f = fixture();
  assert.deepEqual(await f.read(), cardIds);
  f.state.cards = [];
  assert.equal(await f.read(), null);
  f.state.cards = DMX_CLAIM_FENCE_IDS.slice(2, 4);
  assert.deepEqual(await f.read(), f.state.cards);
});

test('preview rejects orphaned snapshots, foreign mapping, wrong collection and invalid card sets', async () => {
  for (const patch of [
    { canonicalHash: otherHash }, { mapping: otherHash }, { collection: controller },
    { cards: [cardIds[0]] }, { cards: [cardIds[0], cardIds[0]] }, { cards: [0, 778] },
    { chainId: '0x1' },
  ]) {
    const f = fixture();
    Object.assign(f.state, patch);
    await assert.rejects(f.read(), JSON.stringify(patch));
  }
});

test('preview validates frozen checkout scope before any provider request', async () => {
  const f = fixture();
  await assert.rejects(readDmxStripeAllocationPreview({}, { ...input, collectionAddress: controller },
    new AbortController().signal, f.providerFetch));
  assert.equal(f.calls.length, 0);
});
