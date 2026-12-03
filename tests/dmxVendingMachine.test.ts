import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import { createElement } from 'react';
import { setupFrontendDom } from './helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, fireEvent, render, waitFor, within } = await import('@testing-library/react');
const { DmxVendingMachine } = await import('../src/ethereum/DmxVendingMachine.tsx');
Object.defineProperty(dom.window.HTMLImageElement.prototype, 'decode', { configurable: true, writable: true, value: async () => {} });

afterEach(cleanup);
after(() => dom.window.close());

test('each coin has its own three-to-five turn release, even when every card is already allocated', async t => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const onClose = t.mock.fn();
  const ids = [63, 27, 75];
  const view = render(createElement(DmxVendingMachine, {
    quantity: 3, reveal: { key: 'checkout', quantity: 3, cardIds: ids }, onClose,
  }));
  const overlay = view.getByRole('dialog');
  const ui = within(overlay);

  for (const [index, id] of ids.entries()) {
    fireEvent.click(overlay);
    fireEvent.keyDown(overlay, { key: 'Escape' });
    assert.equal(onClose.mock.callCount(), 0);
    fireEvent.click(ui.getByRole('button', { name: 'Insert a coin' }));
    await ui.findByText('Turn the knob');
    const knob = ui.getByRole('button', { name: 'Turn the knob' });
    for (let turn = 1; turn <= 3 + index; turn++) {
      assert.equal(ui.queryByRole('img', { name: `Card #${id}` }), null);
      clock += 300;
      fireEvent.click(knob);
      fireEvent.click(knob);
      if (turn === 2 + index) assert.ok(ui.getByText('One more turn'));
    }
    await ui.findByRole('img', { name: `Card #${id}` });
  }

  assert.ok(ui.getByRole('img', { name: '0 coins remaining' }));
  assert.ok(ui.getByRole('button', { name: 'Finish reveal' }));
  fireEvent.click(ui.getByRole('button', { name: 'Show next revealed card' }));
  assert.ok(ui.getByRole('img', { name: 'Card #27' }));
  fireEvent.click(overlay);
  assert.equal(onClose.mock.callCount(), 1);
});

test('turns while waiting cannot release a card and a revised allocation retracts an outdated release', async t => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const machine = (cardIds: number[]) => createElement(DmxVendingMachine, {
    quantity: 1, reveal: { key: 'mint', quantity: 1, cardIds }, onClose: () => {},
  });
  const view = render(machine([]));
  const ui = within(view.getByRole('dialog'));
  fireEvent.click(ui.getByRole('button', { name: 'Insert a coin' }));
  await ui.findByText('Turn the knob');
  const knob = ui.getByRole('button', { name: 'Turn the knob' });
  const turn = () => {
    clock += 300;
    fireEvent.click(knob);
  };
  for (let i = 0; i < 8; i++) turn();
  assert.ok(ui.getByText('Waiting for your card…'));
  assert.equal(ui.queryByRole('button', { name: 'Finish reveal' }), null);
  await act(async () => view.rerender(machine([63])));
  turn();
  assert.ok(ui.getByText('One more turn'));
  turn();
  await act(async () => view.rerender(machine([27])));
  assert.equal(ui.queryByRole('img', { name: 'Card #63' }), null);
  assert.equal(ui.queryByRole('button', { name: 'Finish reveal' }), null);
  turn();
  turn();
  await ui.findByRole('img', { name: 'Card #27' });
  assert.ok(ui.getByRole('button', { name: 'Finish reveal' }));
});

test('a ten-second wait offers an explicit exit without interrupting turns or a late card', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const tick = (ms: number) => act(async () => { clock += ms; t.mock.timers.tick(ms); });
  const onClose = t.mock.fn();
  const machine = (cardIds: number[]) => createElement(DmxVendingMachine, {
    quantity: 1, reveal: { key: 'mint', quantity: 1, cardIds }, onClose,
  });
  const view = render(machine([]));
  const overlay = view.getByRole('dialog');
  const ui = within(overlay);
  fireEvent.load(overlay.querySelector('.dmx-mechanism__machine')!);
  fireEvent.click(ui.getByRole('button', { name: 'Insert a coin' }));
  await tick(0);
  const knob = ui.getByRole('button', { name: 'Turn the knob' });
  knob.focus();
  await tick(9_999);
  fireEvent.click(knob);
  assert.equal(overlay.querySelector('.dmx-vending-wait'), null);
  assert.equal(ui.queryByRole('button', { name: 'Return to shop' }), null);
  fireEvent.keyDown(knob, { key: 'Escape' });
  assert.equal(onClose.mock.callCount(), 0);
  await tick(1);
  assert.ok(overlay.querySelector('.dmx-vending-wait'));
  assert.equal(document.activeElement, knob);
  assert.match(ui.getByRole('status').textContent!, /keep using the machine or return/);
  assert.equal(knob.getAttribute('aria-disabled'), 'false');
  assert.equal(ui.queryByRole('button', { name: /retry/i }), null);
  fireEvent.click(overlay);
  assert.equal(onClose.mock.callCount(), 0);
  fireEvent.keyDown(knob, { key: 'Escape' });
  assert.equal(onClose.mock.callCount(), 1);
  await tick(300);
  fireEvent.click(knob);
  assert.equal(ui.queryByRole('img', { name: 'Card #63' }), null);
  ui.getByRole('button', { name: 'Return to shop' }).focus();
  await act(async () => view.rerender(machine([63])));
  assert.equal(overlay.querySelector('.dmx-vending-wait'), null);
  assert.equal(ui.queryByRole('button', { name: 'Return to shop' }), null);
  assert.equal(document.activeElement, overlay);
  await tick(300);
  fireEvent.click(knob);
  assert.ok(ui.getByText('One more turn'));
  await tick(300);
  fireEvent.click(knob);
  await tick(0);
  assert.ok(ui.getByRole('img', { name: 'Card #63' }));
  fireEvent.click(overlay);
  assert.equal(onClose.mock.callCount(), 2);
});

test('a retryable order failure offers immediate retry and explicit dismissal while keeping the shop inert', async t => {
  const onClose = t.mock.fn();
  const retryOrder = t.mock.fn();
  const view = render(createElement(DmxVendingMachine, {
    quantity: 1, reveal: { key: 'checkout', quantity: 1, cardIds: [], error: 'Order status unavailable.', retryOrder }, onClose,
  }));
  const overlay = view.getByRole('dialog');
  const ui = within(overlay);
  assert.equal(view.container.hasAttribute('inert'), true);
  assert.ok(ui.getByText('Order status unavailable.'));
  assert.ok(overlay.querySelector('.dmx-vending-indicator'));
  assert.equal(overlay.querySelector('.dmx-vending-wait'), null);
  fireEvent.click(ui.getByRole('button', { name: 'Retry checking card order' }));
  assert.equal(retryOrder.mock.callCount(), 1);
  fireEvent.click(overlay);
  assert.equal(onClose.mock.callCount(), 0);
  fireEvent.keyDown(overlay, { key: 'Escape' });
  fireEvent.click(ui.getByRole('button', { name: 'Close' }));
  assert.equal(onClose.mock.callCount(), 2);
});

test('only the current decoded artwork can leave the slot, and retry uses that same image in the pile', async t => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const timers = t.mock.method(window, 'setTimeout');
  const decodes: Array<{image: HTMLImageElement; request: PromiseWithResolvers<void>}> = [];
  t.mock.method(dom.window.HTMLImageElement.prototype, 'decode', function (this: HTMLImageElement) {
    const request = Promise.withResolvers<void>();
    decodes.push({image: this, request});
    return request.promise;
  });
  const machine = (id?: number) => createElement(DmxVendingMachine, {
    quantity: 1,
    reveal: {key: 'purchase', quantity: 1, cardIds: id === undefined ? [] : [id], assignmentUncertain: id === undefined}, onClose() {},
  });
  const view = render(machine(63));
  const overlay = view.getByRole('dialog');
  const ui = within(overlay);
  fireEvent.click(ui.getByRole('button', {name: 'Insert a coin'}));
  await ui.findByText('Turn the knob');
  const turn = () => {
    clock += 300;
    fireEvent.click(ui.getByRole('button', {name: 'Turn the knob'}));
  };
  turn(); turn(); turn();
  assert.equal(overlay.querySelector('.dmx-mechanism__paper'), null);
  await act(async () => view.rerender(machine()));
  assert.match(decodes[0].image.src, /\/63\.webp$/);
  await act(async () => view.rerender(machine(63)));
  assert.equal(decodes.length, 1);
  assert.equal(timers.mock.calls.filter(call => call.arguments[1] === 10_000).length, 1);
  await act(async () => view.rerender(machine(27)));
  assert.equal(decodes.length, 2);
  await act(async () => decodes[0].request.resolve());
  turn();
  assert.equal(ui.queryByText('One more turn'), null);
  await act(async () => decodes[1].request.reject(new Error('Could not decode')));
  assert.ok(ui.getByRole('button', {name: 'Return to shop'}));
  fireEvent.click(ui.getByRole('button', {name: 'Retry loading card artwork'}));
  await waitFor(() => assert.equal(decodes.length, 3));
  const retried = decodes[2];
  assert.match(retried.image.src, /\/27\.webp\?retry=/);
  await act(async () => view.rerender(machine()));
  await act(async () => retried.request.resolve());
  turn();
  assert.equal(ui.queryByText('One more turn'), null);
  await act(async () => view.rerender(machine(27)));
  turn();
  assert.ok(ui.getByText('One more turn'));
  turn();
  assert.ok(overlay.querySelector('.dmx-mechanism__paper img') === retried.image);
  const card = await ui.findByRole('img', {name: 'Card #27'});
  assert.ok(card.querySelector('img') === retried.image);
  assert.equal(decodes.length, 3);
});

test('resizing settles a flying card and an unavailable allocation preserves it', async t => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const machine = (cardIds: number[], assignmentUncertain = false) => createElement(DmxVendingMachine, {
    quantity: 2, reveal: { key: 'checkout', quantity: 2, cardIds, assignmentUncertain }, onClose() {},
  });
  const view = render(machine([63, 27]));
  const ui = within(view.getByRole('dialog'));
  fireEvent.click(ui.getByRole('button', { name: 'Insert a coin' }));
  await ui.findByText('Turn the knob');
  const turn = () => {
    clock += 300;
    fireEvent.click(ui.getByRole('button', { name: 'Turn the knob' }));
  };
  turn();
  turn();
  await ui.findByText('One more turn');
  const animate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate');
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true, value: () => ({ onfinish: null, finish(this: {onfinish?: () => void}) { this.onfinish?.(); }, cancel() {} }),
  });
  t.after(() => {
    if (animate) Object.defineProperty(HTMLElement.prototype, 'animate', animate);
    else Reflect.deleteProperty(HTMLElement.prototype, 'animate');
  });
  turn();
  assert.ok(document.querySelector('.dmx-mechanism__paper'));
  await act(async () => { fireEvent(window, new window.Event('resize')); });
  await ui.findByRole('img', { name: 'Card #63' });
  view.rerender(machine([], true));
  assert.ok(ui.getByRole('img', { name: 'Card #63' }));
  assert.ok(ui.getByRole('img', { name: '1 coin remaining' }));
  await act(async () => { view.rerender(machine([63, 27])); });
  assert.ok(ui.getByRole('img', { name: 'Card #63' }));
  await act(async () => { view.rerender(machine([52, 27])); });
  assert.equal(ui.queryByRole('img', { name: 'Card #63' }), null);
  assert.ok(ui.getByRole('img', { name: '2 coins remaining' }));
});

test('another dialog can take focus without losing the pending reveal or spent coin', async () => {
  const machine = (suspended: boolean) => createElement(DmxVendingMachine, {
    quantity: 1, reveal: {key: 'mint', quantity: 1, cardIds: []}, suspended, onClose() {},
  });
  const view = render(machine(true));
  assert.equal(view.queryByRole('dialog'), null);
  view.rerender(machine(false));
  fireEvent.click(view.getByRole('button', {name: 'Insert a coin'}));
  await view.findByText('Turn the knob');
  view.rerender(machine(true));
  assert.equal(view.queryByRole('dialog'), null);
  assert.equal(view.container.hasAttribute('inert'), false);
  view.rerender(machine(false));
  const ui = within(view.getByRole('dialog'));
  assert.ok(ui.getByRole('button', {name: 'Turn the knob'}));
  assert.ok(ui.getByRole('img', {name: '0 coins remaining'}));
});

test('unmounting the reveal returns keyboard focus to its opener', async () => {
  const opener = document.body.appendChild(document.createElement('button'));
  try {
    opener.focus();
    opener.blur();
    opener.disabled = true;
    const view = render(createElement(DmxVendingMachine, {
      quantity: 1, reveal: { key: 'mint', quantity: 1, cardIds: [], opener }, onClose() {},
    }));
    assert.equal(document.activeElement, view.getByRole('dialog'));
    opener.disabled = false;
    view.unmount();
    await Promise.resolve();
    assert.equal(document.activeElement, opener);
  } finally { opener.remove(); }
});

test('the panel and overlay start with the bundled cabinet and allow exit if it fails', async t => {
  const onClose = t.mock.fn();
  const machine = (active: boolean) => createElement(DmxVendingMachine, {quantity: 1,
    reveal: active ? {key: 'checkout', quantity: 1, cardIds: [63]} : null, onClose});
  const view = render(machine(false));
  assert.equal(view.getByAltText('Divination Machina X vending machine').getAttribute('src'), '/dmx/vending.webp');
  await act(async () => view.rerender(machine(true)));
  const overlay = view.getByRole('dialog');
  const cabinet = overlay.querySelector('img.dmx-mechanism__machine')!;
  assert.equal(cabinet.getAttribute('src'), '/dmx/vending.webp');
  const ui = within(overlay);
  assert.equal(ui.queryByRole('button', {name: 'Return to shop'}), null);
  fireEvent.error(cabinet);
  fireEvent.click(overlay);
  assert.equal(onClose.mock.callCount(), 0);
  fireEvent.click(ui.getByRole('button', {name: 'Retry loading vending machine'}));
  assert.match(cabinet.getAttribute('src')!, /^\/dmx\/vending\.webp\?retry=/);
  assert.equal(ui.queryByRole('button', {name: 'Retry loading vending machine'}), null);
  fireEvent.error(cabinet);
  fireEvent.click(ui.getByRole('button', {name: 'Return to shop'}));
  assert.equal(onClose.mock.callCount(), 1);
});

test('a replacement card lands on top after browsing a previously completed pile', async t => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const machine = (ids: number[]) => createElement(DmxVendingMachine, {quantity: 2,
    reveal: {key: 'checkout', quantity: 2, cardIds: ids}, onClose() {}});
  const view = render(machine([63, 27]));
  const ui = within(view.getByRole('dialog'));
  const vend = async (turns: number, id: number) => {
    fireEvent.click(ui.getByRole('button', {name: 'Insert a coin'}));
    await ui.findByText('Turn the knob');
    for (let i = 0; i < turns; i++) {
      clock += 300;
      fireEvent.click(ui.getByRole('button', {name: 'Turn the knob'}));
    }
    await ui.findByRole('img', {name: `Card #${id}`});
  };
  await vend(3, 63);
  await vend(4, 27);
  fireEvent.click(ui.getByRole('button', {name: 'Show next revealed card'}));
  assert.ok(ui.getByRole('img', {name: 'Card #63'}));
  await act(async () => view.rerender(machine([63, 52])));
  await vend(4, 52);
  assert.equal(ui.queryByRole('img', {name: 'Card #63'}), null);
});
