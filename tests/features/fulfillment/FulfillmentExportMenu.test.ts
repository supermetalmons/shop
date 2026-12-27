import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { createElement, useRef, useState } from 'react';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

setupFrontendDom();
const { cleanup, fireEvent, render } = await import('@testing-library/react');
const { FulfillmentExportMenu } = await import('../../../src/fulfillment/FulfillmentExportMenu.tsx');
const { useDismissibleLayer } = await import('../../../src/hooks/useDismissibleLayer.ts');

afterEach(cleanup);

function Harness({ showCodes = true, loadedCount = 3 }: { showCodes?: boolean; loadedCount?: number }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLButtonElement>(null);
  useDismissibleLayer({ open, rootRef, setOpen, touchStart: true, escapeBehavior: 'always' });
  return createElement('div', { ref: rootRef },
    createElement('button', { ref: returnFocusRef, onClick: () => setOpen(true) }, 'Export'),
    open && createElement(FulfillmentExportMenu, {
      showCodes, loadedCount, returnFocusRef, onClose: () => setOpen(false),
      model: { busy: false, displayedSecretCodeCount: 0, download: async () => assert.fail('Unexpected download') },
    }));
}

function press(key: string) {
  return fireEvent.keyDown(document.activeElement!, { key });
}

test('keyboard navigation selects scope, skips disabled actions and restores focus on Escape', () => {
  const view = render(createElement(Harness));
  const opener = view.getByRole('button', { name: 'Export' });
  fireEvent.click(opener);
  const all = view.getByRole('menuitemradio', { name: 'All matching' });
  const loaded = view.getByRole('menuitemradio', { name: 'Loaded (3)' });
  const orders = view.getByRole('menuitem', { name: 'Download Orders' });
  const addresses = view.getByRole('menuitem', { name: /Download Addresses/ });
  assert.equal(document.activeElement, all);
  assert.equal(press('ArrowRight'), false);
  assert.equal(document.activeElement, loaded);
  assert.equal(loaded.getAttribute('aria-checked'), 'true');
  press('ArrowDown');
  assert.equal(document.activeElement, orders);
  press('ArrowDown');
  assert.equal(document.activeElement, addresses);
  press('ArrowUp');
  assert.equal(document.activeElement, orders);
  press('ArrowUp');
  press('ArrowLeft');
  assert.equal(document.activeElement, all);
  assert.equal(all.getAttribute('aria-checked'), 'true');
  press('End');
  assert.equal(document.activeElement, addresses);
  press('ArrowUp');
  assert.equal(document.activeElement, view.getByRole('menuitem', { name: 'Download Secret Codes ZIP' }));
  press('Home');
  assert.equal(document.activeElement, all);
  assert.equal(press('Escape'), true);
  assert.equal(view.queryByRole('menu'), null);
  assert.equal(document.activeElement, opener);
});

test('empty selections keep navigation inside enabled options and allow Tab to leave', () => {
  const view = render(createElement(Harness, { showCodes: false, loadedCount: 0 }));
  fireEvent.click(view.getByRole('button', { name: 'Export' }));
  press('ArrowRight');
  press('ArrowDown');
  assert.equal(document.activeElement, view.getByRole('menuitemradio', { name: 'All matching' }));
  assert.equal(view.getByRole('menuitemradio', { checked: true }).textContent, 'Loaded (0)');
  assert.equal(press('Tab'), true);
  assert.equal(view.queryByRole('menu'), null);
});
