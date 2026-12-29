import assert from 'node:assert/strict';
import test from 'node:test';
import {encodeEventTopics, keccak256, parseAbi, toHex, zeroAddress} from 'viem';
import {digest} from './mainnet-state.mjs';
import {checkWithdrawalPlan, prepareWithdrawal, withdrawalAmount} from './mainnet-withdraw.mjs';

const controller = '0xce3f7240ec73216826b805dc3982e1fe8ce594f0';
const recipient = '0x669941c26F055B3ee2cfC690f6FFBe50c6952F21';
const data = '0x62810c81000000000000000000000000669941c26f055b3ee2cfc690f6ffbe50c6952f21';
const plan = {chainId: 1, controller, recipient, data, admin: '0xd58d143ca63d9baccc33fdf69ea203f59c58ae93',
  observedBalanceWei: '130000000000000000', maximumFeeWei: '200000000000000',
  step: {nonce: 83, to: controller, value: '0', dataHash: keccak256(data), gasLimit: '43562',
    maxFeePerGas: '224367036', maximumFeeWei: '9773876822232'}};

test('DMX withdrawal binds the previous mainnet recipient, zero value, calldata and fee limit', () => {
  checkWithdrawalPlan(plan, digest(plan));
  assert.throws(() => checkWithdrawalPlan({...plan, block: 1}, digest(plan)));
  for (const change of [{chainId: 11155111}, {controller: recipient}, {recipient: zeroAddress}, {admin: recipient},
    {data: '0x'}, {observedBalanceWei: '0'}, {maximumFeeWei: '300000000000000'},
    ...[{to: recipient}, {value: '1'}, {dataHash: keccak256('0x')}, {maximumFeeWei: '1'},
      {maxFeePerGas: '5000000000', maximumFeeWei: '217810000000000'}].map(step => ({step: {...plan.step, ...step}}))]) {
    const changed = {...plan, ...change};
    assert.throws(() => checkWithdrawalPlan(changed, digest(changed)));
  }
});

test('DMX withdrawal refuses other chains before reading a controller', async () => {
  await assert.rejects(prepareWithdrawal({getChainId: async () => 11155111}), assert.AssertionError);
});

test('withdrawal proof requires one V3 event to the saved recipient for at least the reviewed amount', () => {
  const abi = parseAbi(['event ProceedsWithdrawn(address indexed recipient, uint256 amount)']);
  const log = (to, amount) => ({address: controller, data: toHex(amount, {size: 32}),
    topics: encodeEventTopics({abi, eventName: 'ProceedsWithdrawn', args: {recipient: to}})});
  const valid = log(recipient, 10n);
  assert.equal(withdrawalAmount([valid], '10'), 10n);
  assert.equal(withdrawalAmount([valid], '9'), 10n);
  for (const logs of [[], [valid, valid], [{...valid, address: recipient}], [log(zeroAddress, 10n)], [log(recipient, 9n)]]) {
    assert.throws(() => withdrawalAmount(logs, '10'));
  }
});
