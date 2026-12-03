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

export async function exerciseVending(page, cardIds, selectedQuantity, releaseAssignment) {
  const dialog = vendingDialog(page);
  const touch = await page.evaluate(() => navigator.maxTouchPoints > 0);
  const press = (target, options) => touch ? target.tap(options) : target.click(options);
  const outside = () => press(dialog, {position: {x: 3, y: 3}});
  await dialog.waitFor();
  assert.equal(await dialog.evaluate(element => getComputedStyle(element).cursor), 'pointer');
  await outside();
  const coin = dialog.getByRole('button', {name: 'Insert a coin'});
  await press(dialog.locator('.dmx-coin').last());
  const turn = dialog.getByRole('button', {name: 'Turn the knob'});
  assert.equal(await turn.evaluate(element => getComputedStyle(element).cursor), 'pointer');
  await press(turn);
  const glint = dialog.locator('.dmx-mechanism__glint');
  const firstGlint = await glint.elementHandle();
  await press(turn);
  assert.equal(await firstGlint.evaluate(element => element.isConnected), false, 'Each tap must retrigger the knob highlight');
  await page.emulateMedia({colorScheme: 'light'});
  assert.equal(await glint.evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(0, 0, 0)');
  await page.emulateMedia({colorScheme: 'dark'});
  assert.equal(await glint.evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(255, 251, 234)');
  await page.emulateMedia({colorScheme: null});
  assert.equal(await dialog.locator('.dmx-mechanism__paper, .dmx-pile__card').count(), 0);
  await releaseAssignment();
  for (const [index, id] of cardIds.entries()) {
    if (index) await press(coin);
    const card = dialog.getByRole('img', {name: `Card #${id}`, exact: true});
    const deadline = Date.now() + 30_000;
    while (!await card.count() && !await dialog.locator('.dmx-mechanism__paper').count()) {
      assert.ok(Date.now() < deadline, `Card #${id} never reached the slot`);
      await press(turn);
    }
    await card.waitFor();
    if (index < cardIds.length - 1) {
      await outside();
      assert.equal(await dialog.isVisible(), true);
    }
  }
  assert.equal(await dialog.getByRole('button').count(), 2);
  const lastId = cardIds.at(-1);
  const lastCard = dialog.getByRole('img', {name: `Card #${lastId}`, exact: true});
  const original = await lastCard.boundingBox();
  const machine = await dialog.locator('.dmx-stage').boundingBox();
  const preview = await page.locator('.dmx-machine-preview').boundingBox();
  assert.ok(Math.abs(machine.width - preview.width) < 1, 'Opening the reveal must preserve the machine width');
  const cabinetLeft = machine.x + machine.width * 114 / 1024;
  assert.ok(original.x >= 0 && original.x + original.width <= cabinetLeft, 'The cards must fit to the left of the cabinet artwork');
  assert.ok(original.y < machine.y + machine.height && original.y + original.height > machine.y, 'The pile must sit beside the machine');
  const inspectCard = dialog.getByRole('button', {name: `View card #${lastId} close-up`});
  const returnCard = id => dialog.getByRole('button', {name: `Return card #${id} to the stack`});
  await press(inspectCard);
  await page.waitForFunction(width => {
    const card = document.querySelector('.dmx-pile__card[data-inspecting]');
    if (!card) return false;
    const rect = card.getBoundingClientRect();
    return rect.width > width * 1.25 && Math.abs(rect.x + rect.width / 2 - innerWidth / 2) < 3
      && Math.abs(rect.y + rect.height / 2 - innerHeight / 2) < 3;
  }, original.width);
  assert.equal(await returnCard(lastId).evaluate(element => getComputedStyle(element).cursor), 'pointer');
  if (cardIds.length > 1) {
    const order = cardIds.toReversed();
    const pile = await dialog.getByRole('button', {name: `Swap to card #${order[1]} close-up`}).boundingBox();
    const closeup = await returnCard(lastId).boundingBox();
    assert.ok(pile.x >= 0 && pile.x + pile.width <= closeup.x + 1, 'The remaining stack must be accessible to the left of the enlarged card');
    const x = pile.x + pile.width / 2;
    const y = pile.y + pile.height / 2;
    if (order.length === 2) {
      await dialog.locator('.dmx-pile__card[data-inspecting]').evaluate(card => {
        const hold = new MutationObserver(() => {
          if (!card.hasAttribute('data-tucking')) return;
          hold.disconnect();
          const time = card.getAnimations()[0].effect.getTiming().duration / 4;
          const animations = card.parentElement.getAnimations({subtree: true});
          for (const animation of animations) {
            animation.playbackRate = 0;
            animation.currentTime = time;
          }
          card.addEventListener('click', () => {
            for (const animation of animations) animation.playbackRate = 1;
          }, {once: true});
        });
        hold.observe(card, {attributes: true, attributeFilter: ['data-tucking']});
      });
    }
    const exchange = order.length > 2 && page.evaluate(ids => new Promise(resolve => {
      const cards = ids.map(id => document.querySelector(`.dmx-pile__face[aria-label="Card #${id}"]`).parentElement);
      const [first, , last] = cards;
      const stack = document.querySelector('.dmx-pile__stack-control');
      const deck = stack.getBoundingClientRect();
      const closeup = first.getBoundingClientRect();
      const centerX = rect => rect.left + rect.width / 2;
      const centerY = rect => rect.top + rect.height / 2;
      const deckY = centerY(deck);
      const closeupY = centerY(closeup);
      const distanceFromDeck = rect => Math.hypot(centerX(rect) - centerX(deck), centerY(rect) - deckY);
      const travel = distanceFromDeck(closeup);
      const overlappingDraws = new Set();
      const growingDraws = new Set();
      let taps = 0;
      let rapid = false;
      let peakLift = 0;
      stack.addEventListener('click', () => {
        if (++taps === 2) rapid = first.hasAttribute('data-tucking');
      }, {capture: true});
      const deadline = performance.now() + 5000;
      const sample = () => {
        const boxes = cards.map(card => card.getBoundingClientRect());
        const draw = cards.findIndex(card => card.hasAttribute('data-inspecting'));
        for (const [index, rect] of boxes.entries()) {
          const returning = cards[index].hasAttribute('data-tucking');
          const y = centerY(rect);
          if (returning && rect.width > closeup.width * .94) peakLift = Math.max(peakLift, closeupY - y);
          const topLimit = returning ? Math.min(deckY - 8, closeupY - 20) : Math.min(deckY, closeupY) - 3;
          if (y < topLimit || y > Math.max(deckY, closeupY) + 3)
            return resolve('A card overshot its vertical path');
        }
        if (draw > 0) {
          const outgoing = cards[draw - 1];
          const incoming = cards[draw];
          if (Number(getComputedStyle(incoming).zIndex) <= Number(getComputedStyle(outgoing).zIndex))
            return resolve(`Card #${ids[draw]} dropped behind the card returning to the stack`);
          if (outgoing.hasAttribute('data-tucking')) {
            const returning = boxes[draw - 1];
            if (returning.width > deck.width * 1.2) {
              const distance = distanceFromDeck(boxes[draw]);
              if (distance > travel * .2) return resolve('The incoming card left the stack before the returning card shrank');
              if (distance > 3) overlappingDraws.add(draw);
            }
            if (distanceFromDeck(returning) > 3 && boxes[draw].width > deck.width + (closeup.width - deck.width) * .1)
              growingDraws.add(draw);
          }
        }
        if (taps === 2 && last.getBoundingClientRect().width >= closeup.width - 3) {
          if (overlappingDraws.size !== 2) return resolve('Each incoming card should start moving while its partner returns');
          if (growingDraws.size !== 2) return resolve('Each incoming card should grow toward close-up during the return');
          if (peakLift < 3 || peakLift > 20) return resolve(`Expected a small lift before the outgoing card shrank, saw ${peakLift.toFixed(1)}px`);
          return resolve(rapid ? null : 'The second tap missed the first card’s return');
        }
        if (performance.now() > deadline) return resolve('The second requested card never reached close-up');
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }), order.slice(0, 3));
    for (const [index, id] of [...order.slice(1), lastId].entries()) {
      await dialog.getByRole('button', {name: `Swap to card #${id} close-up`}).waitFor();
      if (order.length === 2 && index === 1) {
        await press(dialog.locator('.dmx-pile__card[data-tucking]'));
      } else if (touch) await page.touchscreen.tap(x, y);
      else await page.mouse.click(x, y);
      await returnCard(id).waitFor();
      if (index === 1 && exchange) assert.equal(await exchange, null);
      assert.equal(await dialog.isVisible(), true);
    }
  }
  await press(returnCard(lastId));
  await inspectCard.waitFor();
  await press(inspectCard);
  await outside();
  await inspectCard.waitFor();
  assert.equal(await dialog.isVisible(), true);
  const slider = page.locator('input[aria-label="Mint quantity"]');
  assert.equal(await slider.inputValue(), String(selectedQuantity), 'Returning a close-up must preserve the purchase quantity');
  const previewCoinRow = '.dmx-machine-preview .dmx-coins';
  const [closingFrame] = await Promise.all([
    dialog.evaluate(overlay => new Promise(resolve => {
      overlay.addEventListener('click', () => {
        const cards = Array.from(overlay.querySelectorAll('.dmx-pile__card'));
        const start = cards.map(card => card.getBoundingClientRect());
        requestAnimationFrame(() => {
          const quantity = document.querySelector('input[aria-label="Mint quantity"]').value;
          const closing = overlay.hasAttribute('data-closing');
          requestAnimationFrame(() => resolve({quantity, closing, stayedVertical: cards.every((card, index) => {
            const {left, top} = card.getBoundingClientRect();
            return Math.abs(left - start[index].left) < 1 && top >= start[index].top - 1;
          })}));
        });
      }, {once: true, capture: true});
    })),
    page.waitForFunction(selector => {
      const row = document.querySelector(selector);
      const style = getComputedStyle(row);
      const opacity = Number(style.opacity);
      return style.visibility === 'visible' && opacity > 0 && opacity < 1 && new DOMMatrixReadOnly(style.transform).m42 > 0;
    }, previewCoinRow),
    page.waitForFunction(y => document.querySelector('.dmx-pile')?.getBoundingClientRect().y > y + 20, original.y),
    outside(),
  ]);
  assert.equal(closingFrame.closing, true);
  assert.equal(closingFrame.quantity, '1', 'The quantity must reset in the first frame of dismissal');
  assert.ok(closingFrame.stayedVertical, 'Interrupting the close-up return must only move the cards down');
  await dialog.waitFor({state: 'detached'});
  const previewCoins = page.locator(previewCoinRow);
  await previewCoins.waitFor({state: 'visible'});
  assert.equal(await previewCoins.locator('.dmx-coin').count(), 1);
  await previewCoins.evaluate(async row => { await Promise.all(row.getAnimations().map(animation => animation.finished)); });
  const restored = await previewCoins.evaluate(row => {
    const style = getComputedStyle(row);
    return style.opacity === '1' && style.transform === 'none';
  });
  assert.ok(restored, 'The returning preview coin must settle at full opacity in its original position');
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
