import assert from 'node:assert/strict';
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, parseAbi } from 'viem';

const abi = parseAbi([
  'function buy(uint256 quantity) payable',
  'event CardsPurchased(address indexed buyer, uint256[] cardIds)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
]);
const buyer = '0x' + '33'.repeat(20);
const hash = '0x' + '44'.repeat(32);
const blockHash = '0x' + '55'.repeat(32);

export function vendingDialog(page) {
  return page.getByRole('dialog', {name: 'Divination Machina X vending machine'});
}

export async function exerciseVending(page, cardIds, releaseAssignment) {
  const dialog = vendingDialog(page);
  const touch = await page.evaluate(() => navigator.maxTouchPoints > 0);
  const press = (target, options) => touch ? target.tap(options) : target.click(options);
  const outside = () => press(dialog, {position: {x: 3, y: 3}});
  await dialog.waitFor();
  await outside();
  const coin = dialog.getByRole('button', {name: 'Insert a coin'});
  await press(coin);
  const turn = dialog.getByRole('button', {name: 'Turn the knob'});
  await press(turn);
  assert.equal(await dialog.locator('.dmx-mechanism__paper, .dmx-pile__card').count(), 0);
  await releaseAssignment();
  for (const [index, id] of cardIds.entries()) {
    if (index) await press(coin);
    const card = dialog.getByRole('img', {name: `Card #${id}`, exact: true});
    const deadline = Date.now() + 30_000;
    while (!await card.count() && !await dialog.locator('.dmx-mechanism__paper').count()) {
      assert.ok(Date.now() < deadline, `Card #${id} never reached the slot`);
      await page.waitForTimeout(240);
      await press(turn);
    }
    await card.waitFor();
    if (index < cardIds.length - 1) {
      await outside();
      assert.equal(await dialog.isVisible(), true);
    }
  }
  await outside();
  await dialog.waitFor({state: 'detached'});
}

export async function installMockWallet(page, config, cardIds) {
  const sent = [];
  const mined = Promise.withResolvers();
  const receipt = {transactionHash: hash, blockHash, blockNumber: '0x20', status: '0x1', logs: [
    ...cardIds.map(id => ({address: config.collectionAddress, data: '0x', topics: encodeEventTopics({abi, eventName: 'Transfer',
      args: {from: config.controllerAddress, to: buyer, tokenId: BigInt(id)}})})),
    {address: config.controllerAddress, topics: encodeEventTopics({abi, eventName: 'CardsPurchased', args: {buyer}}),
      data: encodeAbiParameters([{type: 'uint256[]'}], [cardIds.map(BigInt)])},
  ]};
  await page.exposeFunction('dmxMockWalletRequest', async ({method, params}) => {
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts': return [buyer];
      case 'eth_chainId': return '0xaa36a7';
      case 'eth_blockNumber': return '0x1e';
      case 'eth_getTransactionCount': return '0x0';
      case 'eth_estimateGas': return '0x30d40';
      case 'eth_getTransactionByHash': return null;
      case 'eth_getBlockByNumber': return {hash: blockHash, number: params[0] === 'finalized' ? '0x21' : params[0] === 'latest' ? '0x1e' : params[0]};
      case 'eth_sendTransaction':
        assert.equal(params[0].to, config.controllerAddress);
        assert.equal(params[0].data, encodeFunctionData({abi, functionName: 'buy', args: [BigInt(cardIds.length)]}));
        assert.equal(BigInt(params[0].value), BigInt(config.priceWei) * BigInt(cardIds.length));
        sent.push(hash);
        return hash;
      case 'eth_getTransactionReceipt':
        assert.equal(params[0], hash);
        await mined.promise;
        return receipt;
      default: throw new Error(`Unexpected mock wallet request ${method}`);
    }
  });
  await page.addInitScript(() => { window.ethereum = {request: args => window.dmxMockWalletRequest(args)}; });
  return {sent, mine: mined.resolve};
}
