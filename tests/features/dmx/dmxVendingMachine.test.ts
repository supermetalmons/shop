import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import { createElement, type ComponentProps } from 'react';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, fireEvent, render, waitFor, within } = await import('@testing-library/react');
const { DmxVendingPreview } = await import('../../../src/ethereum/DmxVendingPreview.tsx');
const { renderDmxVendingReveal } = await import('../../../src/ethereum/DmxVendingMachine.tsx');
const DmxVendingMachine = (props: ComponentProps<typeof DmxVendingPreview>) => createElement(DmxVendingPreview, { ...props, renderReveal: renderDmxVendingReveal });
Object.defineProperty(dom.window.HTMLImageElement.prototype, 'decode', { configurable: true, writable: true, value: async () => {} });

afterEach(cleanup);
after(() => dom.window.close());

test('attaching the reveal runtime preserves the visible preview and recovered media', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const onPreviewClick = t.mock.fn();
  const props = { quantity: 1, reveal: null, onClose() {}, onPreviewClick };
  const view = render(createElement(DmxVendingPreview, props));
  const cabinet = view.getByAltText('Divination Machina X vending machine') as HTMLImageElement;
  const coin = view.container.querySelector<HTMLImageElement>('.dmx-coin')!;
  fireEvent.error(cabinet);
  fireEvent.error(coin);
  await act(async () => t.mock.timers.tick(1_000));
  t.mock.timers.reset();
  const sources = [cabinet.src, coin.src];
  fireEvent.load(cabinet);
  fireEvent.load(coin);
  fireEvent.click(view.getByRole('button', { name: 'Highlight mint and checkout options' }));
  assert.equal(onPreviewClick.mock.callCount(), 1);

  view.rerender(createElement(DmxVendingPreview, { ...props, quantity: 3, renderReveal: renderDmxVendingReveal }));
  assert.equal(view.getByAltText('Divination Machina X vending machine'), cabinet);
  assert.equal(view.container.querySelector('.dmx-coin'), coin);
  assert.deepEqual([cabinet.src, coin.src], sources);
  assert.equal(view.container.querySelectorAll('.dmx-coin').length, 3);
  assert.equal(view.queryByRole('dialog'), null);

  view.rerender(createElement(DmxVendingPreview, { ...props, quantity: 3,
    reveal: { key: 'first-mint', quantity: 3, cardIds: [] }, renderReveal: renderDmxVendingReveal }));
  assert.equal(view.getByAltText('Divination Machina X vending machine'), cabinet);
  const overlay = view.getByRole('dialog');
  assert.equal(overlay.querySelector<HTMLImageElement>('.dmx-mechanism__machine')!.src, sources[0]);
  assert.equal(overlay.querySelector<HTMLImageElement>('.dmx-coin')!.src, sources[1]);
});

test('rapid taps respond after coin insertion and during each three-to-five turn release', async t => {
  t.mock.method(performance, 'now', () => 0);
  const onClose = t.mock.fn();
  const ids = [63, 27, 75];
  const view = render(createElement(DmxVendingMachine, {
    quantity: 3, reveal: { key: 'checkout', quantity: 3, cardIds: ids }, onClose,
  }));
  const overlay = view.getByRole('dialog');
  const ui = within(overlay);
  const tapDuringFlight = (knob: HTMLElement, selector: string, responsive: boolean) => {
    const flight = overlay.querySelector(selector);
    assert.ok(flight);
    assert.equal(knob.getAttribute('aria-disabled'), String(!responsive));
    for (let i = 0; i < 2; i++) {
      const stroke = overlay.querySelector('.dmx-mechanism__turn');
      fireEvent.click(knob);
      if (responsive) assert.notEqual(overlay.querySelector('.dmx-mechanism__turn'), stroke);
      else assert.equal(overlay.querySelector('.dmx-mechanism__turn'), stroke);
      assert.equal(overlay.querySelector(selector), flight);
    }
  };

  for (const [index, id] of ids.entries()) {
    fireEvent.click(overlay);
    fireEvent.keyDown(overlay, { key: 'Escape' });
    assert.equal(onClose.mock.callCount(), 0);
    const knob = ui.getByRole('button', { name: 'Insert a coin' });
    fireEvent.click(knob);
    tapDuringFlight(knob, '.dmx-mechanism__coin', false);
    await ui.findByText('Turn the knob');
    for (let turn = 1; turn <= 3 + index; turn++) {
      assert.equal(ui.queryByRole('img', { name: `Card #${id}` }), null);
      fireEvent.click(knob);
      if (turn === 2 + index) assert.ok(ui.getByText('One more turn'));
    }
    tapDuringFlight(knob, '.dmx-mechanism__paper', true);
    await ui.findByRole('img', { name: `Card #${id}` });
    if (index === 0) {
      fireEvent.click(ui.getByRole('button', { name: `View card #${id} close-up` }));
      assert.ok(ui.getByRole('button', { name: `Return card #${id} to the stack` }));
      fireEvent.keyDown(overlay, { key: 'Escape' });
      assert.ok(ui.getByRole('button', { name: 'Insert a coin' }));
    }
  }

  assert.ok(ui.getByRole('img', { name: '0 coins remaining' }));
  assert.equal(ui.getAllByRole('button').length, 2);
  fireEvent.click(ui.getByRole('button', { name: 'View card #75 close-up' }));
  const lowerCard = overlay.querySelector('[aria-label="Card #63"]')!;
  fireEvent.click(lowerCard);
  assert.ok(ui.getByRole('button', { name: 'Return card #27 to the stack' }));
  fireEvent.click(ui.getByRole('button', { name: 'Swap to card #63 close-up' }));
  assert.ok(ui.getByRole('button', { name: 'Return card #63 to the stack' }));
  fireEvent.click(ui.getByRole('button', { name: 'Swap to card #75 close-up' }));
  assert.equal(onClose.mock.callCount(), 0);
  fireEvent.click(ui.getByRole('button', { name: 'Return card #75 to the stack' }));
  const inspect = ui.getByRole('button', { name: 'View card #75 close-up' });
  fireEvent.click(inspect);
  fireEvent.click(overlay);
  assert.ok(ui.getByRole('button', { name: 'View card #75 close-up' }));
  assert.equal(onClose.mock.callCount(), 0);
  fireEvent.click(overlay);
  assert.ok(overlay.hasAttribute('data-closing'));
  assert.equal(onClose.mock.callCount(), 0);
  fireEvent.click(overlay);
  await waitFor(() => assert.equal(onClose.mock.callCount(), 1));
});

for (const reducedMotion of [false, true]) {
  test(`knob feedback stops when the card clears the slot${reducedMotion ? ' with reduced motion' : ''}`, async t => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    t.mock.getter(media, 'matches', () => reducedMotion);
    const flights: Array<{ element: HTMLElement; animation: {
      currentTime: number; onfinish: (() => void) | null; finish: () => void; cancel: () => void;
    } }> = [];
    Object.defineProperty(dom.window.HTMLElement.prototype, 'animate', {
      configurable: true,
      value: function (this: HTMLElement) {
        const animation = { currentTime: 0, onfinish: null as (() => void) | null,
          finish() { this.onfinish?.(); }, cancel() {} };
        flights.push({ element: this, animation });
        return animation;
      },
    });
    t.after(() => { Reflect.deleteProperty(dom.window.HTMLElement.prototype, 'animate'); });
    const view = render(createElement(DmxVendingMachine, {
      quantity: 2, reveal: { key: 'mint', quantity: 2, cardIds: [63, 27] }, onClose() {},
    }));
    const overlay = view.getByRole('dialog');
    const ui = within(overlay);
    await act(async () => {});
    const knob = ui.getByRole('button', { name: 'Insert a coin' });
    const stroke = () => overlay.querySelector('.dmx-mechanism__turn');
    fireEvent.click(knob);
    const coinFlight = flights.find(flight => flight.element.classList.contains('dmx-mechanism__coin'))!;
    assert.ok(coinFlight);
    for (let i = 0; i < 3; i++) fireEvent.click(knob);
    assert.equal(stroke(), null);
    assert.equal(knob.getAttribute('aria-disabled'), 'true');
    await act(async () => coinFlight.animation.finish());
    for (let i = 0; i < 3; i++) {
      const previous = stroke();
      fireEvent.click(knob);
      assert.notEqual(stroke(), previous);
    }
    const cardFlight = flights.find(flight => flight.element.classList.contains('dmx-mechanism__paper'))!;
    assert.ok(cardFlight);
    if (!reducedMotion) {
      cardFlight.animation.currentTime = 480;
      const previous = stroke();
      fireEvent.click(knob);
      assert.notEqual(stroke(), previous);
      cardFlight.animation.currentTime = 482;
    }
    await waitFor(() => assert.equal(knob.getAttribute('aria-disabled'), 'true'));
    const stoppedStroke = stroke();
    const animationCount = flights.length;
    for (let i = 0; i < 3; i++) fireEvent.click(knob);
    assert.equal(stroke(), stoppedStroke);
    assert.equal(flights.length, animationCount);
    assert.equal(ui.queryByRole('img', { name: 'Card #63' }), null);
    await act(async () => cardFlight.animation.finish());
    assert.ok(ui.getByRole('img', { name: 'Card #63' }));
    assert.ok(ui.getByRole('button', { name: 'Insert a coin' }));
    fireEvent.click(knob);
    fireEvent.click(knob);
    assert.equal(stroke(), stoppedStroke);
    assert.equal(knob.getAttribute('aria-disabled'), 'true');
  });
}

test('a zoomed reveal can pan from the cabinet controls to the pile and open a card', async t => {
  const viewport = Object.assign(new window.EventTarget(), {width: 320 / 3, height: 568 / 3, scale: 3, offsetLeft: 141, offsetTop: 208});
  Object.defineProperty(window, 'visualViewport', {configurable: true, value: viewport});
  t.after(() => { Reflect.deleteProperty(window, 'visualViewport'); });
  t.mock.getter(window, 'innerWidth', () => 320);
  t.mock.getter(window, 'innerHeight', () => 568);
  const ids = [63, 27];
  const view = render(createElement(DmxVendingMachine, {quantity: 2, reveal: {key: 'zoom', quantity: 2, cardIds: ids}, onClose() {}}));
  t.mock.method(view.container.querySelector('.dmx-machine-preview')!, 'getBoundingClientRect', () => new dom.window.DOMRect(83, 110, 154, 231));
  fireEvent(window, new window.Event('resize'));
  const overlay = view.getByRole('dialog');
  const ui = within(overlay);
  const value = (name: string) => parseFloat(overlay.style.getPropertyValue('--dmx-' + name));
  const knobX = value('left') + value('width') * .925;
  assert.ok(overlay.hasAttribute('data-overlay-scroll-allow'));
  assert.ok(knobX >= viewport.offsetLeft && knobX <= viewport.offsetLeft + viewport.width);
  for (const [index, id] of ids.entries()) {
    fireEvent.click(ui.getByRole('button', {name: 'Insert a coin'}));
    await ui.findByText('Turn the knob');
    for (let i = 0; i < 3 + index; i++) fireEvent.click(ui.getByRole('button', {name: 'Turn the knob'}));
    await ui.findByRole('img', {name: `Card #${id}`});
  }

  const width = value('pile-width');
  const x = value('pile-x');
  viewport.offsetLeft = 0;
  act(() => { viewport.dispatchEvent(new window.Event('scroll')); });
  assert.equal(value('left'), 83);
  assert.equal(value('pile-x'), x);
  const cabinetLeft = value('left') + value('width') * 114 / 1024;
  const halfHit = 22 / viewport.scale;
  assert.ok(width >= 2 * halfHit);
  assert.ok(x - Math.max(width / 2, halfHit) >= viewport.offsetLeft);
  assert.ok(x + width / 2 <= Math.min(cabinetLeft, viewport.offsetLeft + viewport.width));

  fireEvent.click(ui.getByRole('button', {name: 'View card #27 close-up'}));
  const closeWidth = width * value('closeup-scale');
  const closeX = x + value('closeup-x');
  const stackX = x + value('stack-x');
  assert.ok(closeWidth >= viewport.width * .5 && closeWidth > width, 'The enlarged card must remain readable at high zoom');
  assert.ok(stackX - halfHit >= viewport.offsetLeft && stackX + halfHit <= closeX - closeWidth / 2);
  fireEvent.click(ui.getByRole('button', {name: 'Swap to card #63 close-up'}));
  assert.ok(ui.getByRole('button', {name: 'Return card #63 to the stack'}));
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
  assert.notEqual(ui.getByRole('status').textContent, 'Tap outside to finish');
  await act(async () => view.rerender(machine([63])));
  turn();
  assert.ok(ui.getByText('One more turn'));
  turn();
  await act(async () => view.rerender(machine([27])));
  assert.equal(ui.queryByRole('img', { name: 'Card #63' }), null);
  assert.notEqual(ui.getByRole('status').textContent, 'Tap outside to finish');
  turn();
  turn();
  await ui.findByRole('img', { name: 'Card #27' });
  assert.equal(ui.getByRole('status').textContent, 'Tap outside to finish');
});

test('a slow mint stays open without extra controls and resumes when its card arrives', async t => {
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
  fireEvent.click(overlay);
  fireEvent.keyDown(knob, { key: 'Escape' });
  assert.equal(onClose.mock.callCount(), 0);
  await tick(1);
  assert.equal(document.activeElement, knob);
  assert.match(ui.getByRole('status').textContent!, /Still waiting/);
  assert.equal(knob.getAttribute('aria-disabled'), 'false');
  assert.equal(ui.queryByRole('button', { name: /retry/i }), null);
  assert.equal(ui.getAllByRole('button').length, 1);
  fireEvent.click(overlay);
  assert.equal(onClose.mock.callCount(), 0);
  await tick(300);
  fireEvent.click(knob);
  assert.equal(ui.queryByRole('img', { name: 'Card #63' }), null);
  await act(async () => view.rerender(machine([63])));
  assert.doesNotMatch(ui.getByRole('status').textContent!, /Still waiting/);
  assert.equal(ui.queryByRole('button', { name: 'Return to shop' }), null);
  assert.equal(document.activeElement, knob);
  await tick(300);
  fireEvent.click(knob);
  assert.ok(ui.getByText('One more turn'));
  await tick(300);
  fireEvent.click(knob);
  await tick(0);
  assert.ok(ui.getByRole('img', { name: 'Card #63' }));
  fireEvent.click(overlay);
  assert.equal(onClose.mock.callCount(), 0);
  fireEvent(window, new window.Event('resize'));
  assert.equal(onClose.mock.callCount(), 1);
  await tick(400);
  assert.equal(onClose.mock.callCount(), 1);
});

test('a verified failure appears beside Close and clears if the mint recovers', async () => {
  const machine = (error?: string) => createElement(DmxVendingMachine, {
    quantity: 1, reveal: { key: 'mint', quantity: 1, cardIds: error ? [] : [63], error }, onClose() {},
  });
  const message = 'This mint did not deliver any cards.';
  const view = render(machine(message));
  const dialog = within(view.getByRole('dialog'));
  const status = dialog.getByRole('status');
  const close = { name: 'Close vending machine' };
  const closeButton = dialog.getByRole('button', close);
  assert.equal(dialog.getByText(message), status);
  assert.ok(status.closest('.dmx-vending-error')?.contains(closeButton));
  assert.equal(dialog.getByRole('button', { name: 'Insert a coin' }).getAttribute('aria-disabled'), 'true');
  closeButton.focus();
  assert.ok(document.activeElement === closeButton);
  await act(async () => view.rerender(machine()));
  assert.ok(document.activeElement === view.getByRole('dialog'));
  assert.equal(dialog.getByRole('status'), status);
  assert.equal(status.closest('.dmx-vending-error'), null);
  assert.equal(dialog.queryByText(message), null);
  assert.equal(dialog.queryByRole('button', close), null);
  assert.equal(dialog.getByRole('button', { name: 'Insert a coin' }).getAttribute('aria-disabled'), 'false');
});

test('a retryable order failure keeps retrying silently until it recovers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const onClose = t.mock.fn();
  const retryOrder = t.mock.fn();
  const view = render(createElement(DmxVendingMachine, {
    quantity: 1, reveal: { key: 'checkout', quantity: 1, cardIds: [], error: 'Order status unavailable.', retryOrder }, onClose,
  }));
  const overlay = view.getByRole('dialog');
  const ui = within(overlay);
  assert.equal(view.container.hasAttribute('inert'), true);
  assert.ok(ui.getByText('Order status unavailable.'));
  assert.equal(ui.getAllByRole('button').length, 1);
  fireEvent.click(overlay.querySelector('.dmx-coin')!);
  assert.equal(onClose.mock.callCount(), 0);
  assert.equal(retryOrder.mock.callCount(), 0);
  await act(async () => t.mock.timers.tick(1_000));
  assert.equal(retryOrder.mock.callCount(), 1);
  fireEvent.click(overlay);
  assert.equal(onClose.mock.callCount(), 0);
  for (const [delay, count] of [[3_000, 2], [10_000, 3], [10_000, 4]]) {
    await act(async () => t.mock.timers.tick(delay));
    assert.equal(retryOrder.mock.callCount(), count);
    fireEvent.click(overlay);
    assert.equal(onClose.mock.callCount(), 0);
    assert.equal(ui.getAllByRole('button').length, 1);
  }
  await act(async () => view.rerender(createElement(DmxVendingMachine, {
    quantity: 1, reveal: { key: 'checkout', quantity: 1, cardIds: [63] }, onClose,
  })));
  await act(async () => t.mock.timers.tick(10_000));
  assert.equal(retryOrder.mock.callCount(), 4);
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
  assert.equal(decodes.length, 2);
  await waitFor(() => assert.equal(decodes.length, 3), {timeout: 2_500});
  const retried = decodes[2];
  assert.match(retried.image.src, /\/27\.webp\?retry=/);
  await act(async () => view.rerender(machine()));
  await act(async () => retried.request.resolve());
  turn();
  assert.equal(ui.queryByText('One more turn'), null);
  await act(async () => view.rerender(machine(27)));
  turn();
  assert.ok(ui.getByText('One more turn'));
  assert.equal(overlay.querySelector('.dmx-mechanism__lip img'), retried.image);
  turn();
  assert.ok(overlay.querySelector('.dmx-mechanism__paper img') === retried.image);
  const card = await ui.findByRole('img', {name: 'Card #27'});
  assert.ok(card.querySelector('img') === retried.image);
  assert.equal(decodes.length, 3);
});

test('tapping a visible coin after a slow artwork load keeps the reveal and original request alive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const art = Promise.withResolvers<void>();
  const decode = t.mock.method(dom.window.HTMLImageElement.prototype, 'decode', () => art.promise);
  const onClose = t.mock.fn();
  const view = render(createElement(DmxVendingMachine, {
    quantity: 1, reveal: {key: 'mint', quantity: 1, cardIds: [63]}, onClose,
  }));
  const overlay = view.getByRole('dialog');
  const ui = within(overlay);
  fireEvent.load(overlay.querySelector('.dmx-mechanism__machine')!);
  await act(async () => t.mock.timers.tick(10_000));
  assert.match(ui.getByRole('status').textContent!, /Still waiting/);
  fireEvent.click(overlay.querySelector('.dmx-coin')!);
  await act(async () => t.mock.timers.tick(0));
  assert.equal(onClose.mock.callCount(), 0);
  assert.equal(decode.mock.callCount(), 1);
  await act(async () => art.resolve());
  assert.equal(ui.getByRole('status').textContent, 'Turn the knob');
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

test('a new lookup for the same checkout resets the machine while ordinary polling preserves progress', async () => {
  const machine = (lookupId: number) => createElement(DmxVendingMachine, {
    quantity: 1, reveal: { key: 'checkout', lookupId, quantity: 1, cardIds: [], assignmentUncertain: true }, onClose() {},
  });
  const view = render(machine(1));
  fireEvent.click(view.getByRole('button', { name: 'Insert a coin' }));
  await view.findByText('Turn the knob');
  view.rerender(machine(1));
  assert.ok(view.getByRole('img', { name: '0 coins remaining' }));
  view.rerender(machine(2));
  assert.ok(within(view.getByRole('dialog')).getByRole('img', { name: '1 coin remaining' }));
  assert.ok(view.getByRole('button', { name: 'Insert a coin' }));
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

test('the cabinet keeps retrying automatically until it recovers with a shared source', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const tick = (ms: number) => act(async () => t.mock.timers.tick(ms));
  let online = false;
  t.mock.getter(dom.window.Navigator.prototype, 'onLine', () => online);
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
  fireEvent.click(overlay);
  assert.equal(onClose.mock.callCount(), 0);
  fireEvent.error(cabinet);
  fireEvent.error(view.getByAltText('Divination Machina X vending machine'));
  fireEvent.click(overlay);
  assert.equal(onClose.mock.callCount(), 0);
  await tick(1_000);
  assert.equal(cabinet.getAttribute('src'), '/dmx/vending.webp');
  online = true;
  fireEvent(window, new window.Event('online'));
  const firstRetry = cabinet.getAttribute('src');
  assert.match(firstRetry!, /^\/dmx\/vending\.webp\?retry=/);
  assert.equal(view.getByAltText('Divination Machina X vending machine').getAttribute('src'), firstRetry);
  assert.equal(ui.getByRole('button', {name: 'Insert a coin'}).getAttribute('aria-disabled'), 'true');
  fireEvent.error(cabinet);
  await tick(3_000);
  const lastRetry = cabinet.getAttribute('src');
  assert.notEqual(lastRetry, firstRetry);
  fireEvent.error(cabinet);
  await tick(10_000);
  const recoveredSrc = cabinet.getAttribute('src');
  assert.notEqual(recoveredSrc, lastRetry);
  assert.equal(view.getByAltText('Divination Machina X vending machine').getAttribute('src'), recoveredSrc);
  fireEvent.load(cabinet);
  await tick(30_000);
  assert.equal(cabinet.getAttribute('src'), recoveredSrc);
  assert.equal(ui.getByRole('button', {name: 'Insert a coin'}).getAttribute('aria-disabled'), 'false');
  fireEvent.click(overlay);
  assert.equal(onClose.mock.callCount(), 0);
});

test('coin recovery updates the preview, reveal, and flying coin together', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const tick = (ms: number) => act(async () => t.mock.timers.tick(ms));
  const view = render(createElement(DmxVendingMachine, {
    quantity: 2, reveal: {key: 'coins', quantity: 2, cardIds: [63, 27]}, onClose() {},
  }));
  const overlay = view.getByRole('dialog');
  const coins = () => Array.from(document.querySelectorAll<HTMLImageElement>('.dmx-coin'));
  const originalSrc = coins()[0].src;
  fireEvent.error(overlay.querySelector('.dmx-coin')!);
  fireEvent.load(overlay.querySelectorAll('.dmx-coin')[1]);
  await tick(1_000);
  const retrySrc = coins()[0].src;
  assert.notEqual(retrySrc, originalSrc);
  assert.ok(coins().every(coin => coin.src === retrySrc));
  coins().forEach(coin => fireEvent.load(coin));
  fireEvent.click(within(overlay).getByRole('button', {name: 'Insert a coin'}));
  const flying = overlay.querySelector<HTMLImageElement>('.dmx-mechanism__coin')!;
  assert.equal(flying.src, retrySrc);
  fireEvent.error(flying);
  await tick(3_000);
  const recoveredSrc = coins()[0].src;
  assert.notEqual(recoveredSrc, retrySrc);
  assert.ok(coins().every(coin => coin.src === recoveredSrc));
  coins().forEach(coin => fireEvent.load(coin));
  await tick(30_000);
  assert.ok(coins().every(coin => coin.src === recoveredSrc));
});

test('stalled cabinet and coin requests restart automatically and stop after loading', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const tick = (ms: number) => act(async () => t.mock.timers.tick(ms));
  const view = render(createElement(DmxVendingMachine, {quantity: 1, reveal: null, onClose() {}}));
  const cabinet = view.getByAltText('Divination Machina X vending machine') as HTMLImageElement;
  const coin = view.container.querySelector<HTMLImageElement>('.dmx-coin')!;
  await tick(30_000);
  assert.match(cabinet.src, /\?retry=/);
  assert.match(coin.src, /\?retry=/);
  const loaded = [cabinet.src, coin.src];
  fireEvent.load(cabinet);
  fireEvent.load(coin);
  await tick(60_000);
  assert.deepEqual([cabinet.src, coin.src], loaded);
});

test('new and resumed reveals restart the image watchdogs', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const tick = (ms: number) => act(async () => t.mock.timers.tick(ms));
  const machine = (key: string | null, suspended = false) => createElement(DmxVendingMachine, {
    quantity: 1, reveal: key ? {key, quantity: 1, cardIds: [63]} : null, suspended, onClose() {},
  });
  const view = render(machine('first'));
  const loadImages = () => document.querySelectorAll('img').forEach(image => fireEvent.load(image));
  const sources = () => Array.from(view.getByRole('dialog').querySelectorAll<HTMLImageElement>('.dmx-mechanism__machine, .dmx-coin'), image => image.src);
  loadImages();
  const original = sources();
  view.rerender(machine(null));
  view.rerender(machine('second'));
  await tick(30_000);
  const retried = sources();
  assert.ok(retried.every((src, index) => src !== original[index]));
  loadImages();
  view.rerender(machine('second', true));
  view.rerender(machine('second'));
  await tick(30_000);
  assert.ok(sources().every((src, index) => src !== retried[index]));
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
  fireEvent.click(ui.getByRole('button', {name: 'View card #27 close-up'}));
  fireEvent.click(ui.getByRole('button', {name: 'Swap to card #63 close-up'}));
  await act(async () => view.rerender(machine([63, 52])));
  assert.ok(ui.getByRole('button', {name: 'Return card #63 to the stack'}));
  fireEvent.click(ui.getByRole('button', {name: 'Return card #63 to the stack'}));
  await vend(4, 52);
  assert.equal(ui.queryByRole('img', {name: 'Card #63'}), null);
});
