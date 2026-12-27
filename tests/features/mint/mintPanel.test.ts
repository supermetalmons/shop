import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, useEffect } from 'react';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, fireEvent, render, within } = await import('@testing-library/react');
const { MintPanel, MintPanelTitle } = await import('../../../src/components/MintPanel.tsx');
const { MintPanelActions } = await import('../../../src/components/MintPanelActions.tsx');
const { mintPanelPreviewQuantity } = await import('../../../src/components/MintPreview.tsx');
const { shouldFetchMintProgress } = await import('../../../src/hooks/useMintProgress.ts');
const { resolveDropXProfile } = await import('../../../src/lib/dropSocialLinks.ts');
const { resolveAppRoute } = await import('../../../src/routes.ts');
const { useShopDrop } = await import('../../../src/shop/useShopDrop.ts');
const { useShopNotifications } = await import('../../../src/shop/ui/useShopNotifications.ts');
const { ShopPurchaseSection } = await import('../../../src/shop/ui/ShopPurchaseSection.tsx');
const { NotifySubscription } = await import('../../../src/components/NotifySubscription.tsx');
const { DropsPanel } = await import('../../../src/components/DropsPanel.tsx');
const { dropPolicy, mintPanelPreview } = await import('../../../src/config/dropsExtraContent.ts');
type Props = Extract<Parameters<typeof MintPanel>[0], { mode: 'purchase' }>;

afterEach(cleanup);
after(() => dom.window.close());

function panelProps(overrides: Partial<Props> = {}): Props {
  return {
    mode: 'purchase',
    stats: { minted: 0, total: 15, remaining: 15, maxPerTx: 5 },
    onMint: () => undefined,
    busy: false,
    boxNamePrefix: 'pack',
    priceSol: 1,
    discountPriceSol: 1,
    maxSupply: 15,
    maxPerTx: 5,
    ...overrides,
  };
}

function stripeOnlyProps(overrides: Partial<Props> = {}): Props {
  return panelProps({
    stats: { minted: 0, total: 15, remaining: 15, maxPerTx: 1 },
    solanaMintVisible: false,
    title: 'Card NFT Binder',
    boxNamePrefix: 'binder',
    dropId: 'card_nft_binder',
    priceSol: 1_000_000,
    discountPriceSol: 1_000_000,
    maxPerTx: 1,
    onStripePaymentClick: () => undefined,
    stripePaymentVisible: true,
    stripePaymentUnitAmountCents: 10_000,
    ...overrides,
  });
}

function sizedPanelProps(overrides: Partial<Props> = {}): Props {
  return panelProps({
    dropId: 'little_swag_hoodies',
    mintSelection: {
      kind: 'size',
      options: [
        { key: 'L', label: 'L', startId: 1, endId: 5 },
        { key: 'XL', label: 'XL', startId: 6, endId: 10 },
        { key: '2XL', label: '2XL', startId: 11, endId: 15 },
      ],
    },
    ...overrides,
  });
}

for (const fixture of [
  {
    name: 'title help', button: 'Drop info', dialog: 'Drop info',
    element: () => createElement(MintPanelTitle, { title: 'Drop', helpContent: 'About this drop' }),
  },
  {
    name: 'pack status', button: 'Card status', dialog: 'Card status',
    element: () => createElement(MintPanel, {
      mode: 'announcement', showPackStatusInfo: true, terminalAction: { statusText: 'Coming soon' },
    }),
  },
  {
    name: 'size guide', button: 'Size info', dialog: 'Hoodie sizing',
    element: () => createElement(MintPanel, sizedPanelProps()),
  },
]) {
  test(`${fixture.name} keeps mouse-only outside dismissal and consumes only unhandled Escape`, () => {
    const view = render(fixture.element());
    const trigger = view.getByRole('button', { name: fixture.button });
    fireEvent.click(trigger);
    const popover = view.getByRole('dialog', { name: fixture.dialog });
    fireEvent.mouseDown(popover);
    fireEvent.touchStart(document.body);
    const handledEscape = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    handledEscape.preventDefault();
    fireEvent(document, handledEscape);
    assert.equal(view.getByRole('dialog', { name: fixture.dialog }), popover);

    const escape = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    fireEvent(document, escape);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(view.queryByRole('dialog', { name: fixture.dialog }), null);

    fireEvent.click(trigger);
    fireEvent.mouseDown(document.body);
    assert.equal(view.queryByRole('dialog', { name: fixture.dialog }), null);
  });
}

test('drop X profiles cover every current storefront family and inherit across environments', () => {
  const expectedProfiles = new Map([
    ['little_swag_boxes', ['@supermetalx', 'https://x.com/supermetalx/status/2004991803301548393']],
    ['little_swag_hoodies', ['@supermetalx', 'https://x.com/supermetalx/status/2046959410287669381']],
    ['card_nft_2', ['@bis__cut', 'https://x.com/bis__cut/status/2065174935983595934']],
    ['poncho_drifella', ['@bis__cut', 'https://x.com/bis__cut/status/2039338450969641143']],
    ['drifella_shirt', ['@bis__cut', 'https://x.com/bis__cut/status/2080020123058876494']],
    ['card_nft_binder', ['@bis__cut', 'https://x.com/bis__cut/status/2082471519683326394']],
    ['clear_cards', ['@gucci4mycat', 'https://x.com/gucci4mycat']],
  ]);

  for (const [dropId, [handle, href]] of expectedProfiles) {
    assert.deepEqual(resolveDropXProfile(dropId), { handle, href });
  }

  assert.deepEqual(resolveDropXProfile('little_swag_hoodies_devnet'), {
    handle: '@supermetalx',
    href: 'https://x.com/supermetalx/status/2046959410287669381',
  });
  assert.equal(resolveDropXProfile('future_unassigned_drop'), null);
});

test('clear cards keep a single pack preview as mint quantity changes', () => {
  assert.equal(mintPanelPreviewQuantity('clear_cards', 15, false), 1);
  assert.equal(mintPanelPreviewQuantity('clear_cards_devnet_v2', 8, false), 1);
  assert.equal(mintPanelPreviewQuantity('little_swag_boxes', 3, false), 3);
  assert.equal(mintPanelPreviewQuantity('card_nft_2', 3, true), 1);
});

for (const { path, family, title, image } of [
  { path: '/doge_day_2026', family: 'doge_day_2026', title: 'Doge Day 2026', image: '/drops/doge_day_2026/cover.jpg' },
  { path: '/111k', family: '111k', title: '111k', image: 'https://cdn.lil.org/nft/111k/placeholder.png' },
]) {
  test(`${title} displays its cover and ${path === '/111k' ? 'links to VVV' : 'subscribes to its family'} without purchase controls`, async t => {
    const route = resolveAppRoute({ pathname: `${path}/` });
    const requests: unknown[] = [];
    const announcements: string[] = [];
    t.mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
      assert.match(String(input), /\/notifications\/subscribe$/);
      assert.equal(init?.method, 'POST');
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ subscribed: true });
    });
    const unexpectedPurchase = () => assert.fail('An upcoming drop must not initiate a purchase');
    function Announcement() {
      const drop = useShopDrop(route);
      const dropFamily = drop.upcomingDropRoute?.dropFamily ?? drop.routeDrop?.dropFamily;
      const notifications = useShopNotifications(drop.normalizedCurrentPath, Boolean(drop.upcomingDropRoute), false);
      return createElement('div', null,
        createElement(ShopPurchaseSection, {
          ...drop,
          minting: false,
          discountMinting: false,
          stripePaymentBusy: false,
          successfulMintToken: 0,
          discountAvailable: false,
          discountMaxQuantity: 0,
          handleMint: unexpectedPurchase,
          handleDiscountMint: unexpectedPurchase,
          handleStripePayment: unexpectedPurchase,
          mintStatsReady: false,
          packStatusDropId: null,
          packStatusBreakdown: undefined,
          packStatusDisplayLabels: null,
          effectiveMintStats: undefined,
          connectedWallet: undefined,
          publicKey: null,
          walletBusy: false,
          showToast: unexpectedPurchase,
          handleOpenNotify: notifications.handleOpenNotify,
        }),
        createElement(NotifySubscription, {
          open: notifications.notifyOpen,
          onOpenChange: notifications.handleNotifyOpenChange,
          onSubscribed: (announcement) => { announcements.push(announcement); },
          dropFamily: dropFamily === 'default' ? undefined : dropFamily,
        }),
      );
    }

    const view = render(createElement(Announcement));
    assert.ok(view.getByText(title));
    assert.ok(view.getByText(path === '/111k' ? 'Live' : 'Soon'));
    const cover = view.container.querySelector<HTMLImageElement>('.mint-panel__preview img');
    assert.equal(cover?.getAttribute('src'), image);
    if (path === '/doge_day_2026') assert.ok(cover?.closest('.mint-panel__preview--doge-day-2026'));
    assert.equal(view.queryByRole('slider'), null);
    assert.equal(view.queryByRole('button', { name: /Mint|Checkout|Pay/i }), null);
    assert.equal(view.container.querySelector('form'), null);
    assert.equal(view.queryByRole('dialog'), null);

    if (path === '/111k') {
      const link = view.getByRole('link', { name: 'Mint on VVV' });
      assert.equal(link.getAttribute('href'), 'https://www.vvv.so/111k');
      assert.equal(link.getAttribute('target'), '_blank');
      assert.ok(link.getAttribute('rel')?.includes('noreferrer'));
      fireEvent.click(link);
      assert.equal(view.queryByRole('button', { name: 'Notify Me' }), null);
      assert.equal(view.queryByRole('dialog'), null);
      assert.deepEqual(requests, []);
      return;
    }

    fireEvent.click(view.getByRole('button', { name: 'Notify Me' }));
    assert.ok(view.getByRole('dialog', { name: 'Notify me' }));
    assert.ok(view.getByRole('textbox', { name: 'Email' }));
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    assert.equal(view.queryByRole('dialog'), null);

    fireEvent.click(view.getByRole('button', { name: 'Notify Me' }));
    fireEvent.change(view.getByRole('textbox', { name: 'Email' }), { target: { value: 'person@example.com' } });
    await act(async () => { fireEvent.click(view.getByRole('button', { name: 'OK' })); });
    assert.deepEqual(requests, [{ email: 'person@example.com', dropFamily: family }]);
    assert.deepEqual(announcements, ['You’re on the list.']);
    assert.equal(view.queryByRole('dialog'), null);
  });
}

test('announcement pages remain accessible by URL without adding home grid tiles', () => {
  const view = render(createElement(DropsPanel));
  assert.equal(view.queryByRole('link', { name: 'Doge Day 2026' }), null);
  assert.equal(view.queryByRole('link', { name: '111k' }), null);
  assert.ok(view.getByRole('link', { name: 'Poncho Drifella' }));
});

test('the lightweight catalog matches the product images and proportions for single-preview drops', () => {
  const view = render(createElement(DropsPanel));
  for (const dropId of ['clear_cards', 'little_swag_boxes', 'poncho_drifella', 'little_swag_hoodies', 'drifella_shirt']) {
    const tile = view.container.querySelector<HTMLImageElement>(`a[href="/${dropId}"] img`);
    assert.ok(tile, dropId);
    const preview = mintPanelPreview(dropPolicy(dropId));
    assert.equal(tile.getAttribute('src'), preview.previewImageUrl);
    assert.equal(tile.width, Math.round(preview.aspectRatio * tile.height));
  }
});

test('switching purchase to announcement and back mounts one showcase and resets purchase quantity', () => {
  let mounts = 0;
  let unmounts = 0;
  function PrimaryPreview() {
    useEffect(() => {
      mounts += 1;
      return () => { unmounts += 1; };
    }, []);
    return createElement('canvas');
  }
  const purchaseProps = panelProps({
    dropId: 'clear_cards_devnet_v2',
    stats: { minted: 0, total: 192, remaining: 192, maxPerTx: 15 },
    maxSupply: 192,
    maxPerTx: 15,
    boxMedia: { imageSrc: '/clear-card.webp' },
  });
  const view = render(createElement(MintPanel, purchaseProps));
  const quantity = view.getByRole('slider', { name: 'Mint quantity' });
  fireEvent.change(quantity, { target: { value: '15' } });
  assert.equal((quantity as HTMLInputElement).value, '15');

  view.rerender(createElement(MintPanel, {
    mode: 'announcement',
    dropId: 'mi_note_cards',
    boxMedia: { imageSrc: '/pack-1.webp', aspectRatio: 1050 / 1400 },
    renderPreviewPrimary: () => createElement(PrimaryPreview),
    previewPrimaryKey: 'mi-note-cards-devnet-showcase',
    terminalAction: { statusText: 'Soon', buttonText: 'Notify Me', onClick: () => undefined },
  }));
  assert.equal(view.queryByRole('slider'), null);
  assert.equal(view.container.querySelector('form'), null);
  assert.equal(view.container.querySelectorAll('canvas').length, 1);
  assert.equal(mounts, 1);
  assert.equal(unmounts, 0);
  view.rerender(createElement(MintPanel, purchaseProps));
  assert.equal((view.getByRole('slider', { name: 'Mint quantity' }) as HTMLInputElement).value, '1');
  assert.equal(view.queryByRole('button', { name: 'Notify Me' }), null);
  assert.equal(mounts, 1);
  assert.equal(unmounts, 1);
  view.unmount();
  assert.equal(unmounts, 1);
});

test('quantity changes update the mint label, price, and submitted quantity', async () => {
  const minted: number[] = [];
  const view = render(createElement(MintPanel, panelProps({ onMint: (quantity) => { minted.push(quantity); } })));
  const quantity = view.getByRole('slider', { name: 'Mint quantity' });
  assert.match(view.getByRole('button', { name: /Mint/ }).textContent!, /1 pack.*1 SOL/);

  fireEvent.change(quantity, { target: { value: '3' } });
  assert.equal((quantity as HTMLInputElement).value, '3');
  const mint = view.getByRole('button', { name: /Mint/ });
  assert.match(mint.textContent!, /3 packs.*3 SOL/);
  await act(async () => { fireEvent.click(mint); });
  assert.deepEqual(minted, [3]);
});

test('a pointer release requires the same active mint button and quote, while keyboard activation still works', async () => {
  let mints = 0;
  const props = panelProps({ onMint: () => { mints++; } });
  const view = render(createElement(MintPanel, props));
  const mint = view.getByRole('button', { name: /Mint/ });
  const click = async () => act(async () => { fireEvent.click(mint, { detail: 1 }); });
  await click();
  fireEvent.pointerDown(mint);
  view.rerender(createElement(MintPanel, { ...props, priceSol: 2 }));
  await click();
  fireEvent.pointerDown(mint);
  fireEvent.pointerCancel(mint);
  await click();
  assert.equal(mints, 0);
  fireEvent.pointerDown(mint);
  await click();
  assert.equal(mints, 1);
  await act(async () => { fireEvent.click(mint, { detail: 0 }); });
  assert.equal(mints, 2);
});

test('a price change during Space cancels only that checkout activation', async () => {
  let payments = 0;
  const props = stripeOnlyProps({ onStripePaymentClick: () => { payments++; } });
  const view = render(createElement(MintPanel, props));
  const checkout = view.getByRole('button', { name: /Checkout/ });
  const space = { key: ' ', code: 'Space' };
  const release = () => act(async () => {
    if (fireEvent.keyUp(checkout, space)) fireEvent.click(checkout, { detail: 0 });
  });
  checkout.focus();
  fireEvent.keyDown(checkout, space);
  view.rerender(createElement(MintPanel, { ...props, stripePaymentUnitAmountCents: 20_000 }));
  fireEvent.keyDown(checkout, { ...space, repeat: true });
  await release();
  assert.equal(payments, 0);
  await act(async () => { fireEvent.click(checkout, { detail: 0 }); });
  assert.equal(payments, 1);
  fireEvent.keyDown(checkout, space);
  await release();
  assert.equal(payments, 2);
});

for (const action of ['Mint', 'Checkout']) {
  test(`changing size during a ${action} press requires a fresh click`, async () => {
    const sizes: Array<string | undefined> = [];
    const submit = (_quantity: number, size?: string) => { sizes.push(size); };
    const view = render(createElement(MintPanel, sizedPanelProps({
      onMint: submit, stripePaymentVisible: true, stripePaymentUnitAmountCents: 21_900, onStripePaymentClick: submit,
    })));
    fireEvent.click(view.getByRole('radio', { name: 'L' }));
    const button = view.getByRole('button', { name: new RegExp(action) });
    fireEvent.pointerDown(button);
    fireEvent.click(view.getByRole('radio', { name: 'XL' }), { detail: 0 });
    fireEvent.pointerUp(button);
    await act(async () => { fireEvent.click(button, { detail: 1 }); });
    assert.deepEqual(sizes, []);
    fireEvent.pointerDown(button);
    fireEvent.pointerUp(button);
    await act(async () => { fireEvent.click(button, { detail: 1 }); });
    assert.deepEqual(sizes, ['XL']);
  });
}

test('shared mint actions preserve exact ETH price text and currency in discount announcements', () => {
  const props: Parameters<typeof MintPanelActions>[0] = {
    formId: 'ethereum-mint',
    showStripePaymentButton: false,
    showMintButton: true,
    stripePaymentPending: false,
    submitBusy: false,
    disabled: false,
    useDiscountMint: false,
    showQuantitySlider: true,
    quantityLabel: '3 crates',
    stripePaymentDisplayPriceLabel: undefined,
    totalPriceLabel: '0.000300000000000003',
    totalDiscountPriceLabel: '0.000150000000000003',
    currencyLabel: 'ETH',
    onStripePayment: async () => {},
  };
  const view = render(createElement(MintPanelActions, props));
  assert.ok(view.getByRole('button', { name: /Mint\s*3 crates\s*0\.000300000000000003 ETH/ }));
  assert.doesNotMatch(view.container.textContent!, /SOL/);

  view.rerender(createElement(MintPanelActions, { ...props, useDiscountMint: true }));
  const discounted = view.getByRole('button', {
    name: 'Mint with discount for 0.000150000000000003 ETH. Regular price 0.000300000000000003 ETH.',
  });
  assert.match(discounted.textContent!, /0\.000300000000000003.*0\.000150000000000003.*ETH/);
  assert.doesNotMatch(view.container.textContent!, /SOL/);
});

test('Mint keeps its quantity and price during passive discount checks without blocking checkout', async () => {
  const actions: string[] = [];
  const props = panelProps({
    onMint: () => { actions.push('mint'); },
    stripePaymentVisible: true, stripePaymentUnitAmountCents: 1000,
    onStripePaymentClick: () => { actions.push('checkout'); },
  });
  const view = render(createElement(MintPanel, { ...props, discountChecking: true }));
  const mint = () => view.getByRole('button', { name: /^Mint\s*1 pack\s*1 SOL$/ }) as HTMLButtonElement;
  const checking = mint();
  assert.ok(checking.disabled);
  fireEvent.submit(checking.form!);
  await act(async () => { fireEvent.click(view.getByRole('button', { name: /Checkout/ })); });
  assert.deepEqual(actions, ['checkout']);
  view.rerender(createElement(MintPanel, props));
  await act(async () => { fireEvent.click(mint()); });
  assert.deepEqual(actions, ['checkout', 'mint']);
});

test('a Solana Mint click awaiting a price keeps the label, locks the order and restores focus on a new discount', async () => {
  const props = panelProps({
    discountPriceSol: 0.5, discountMaxQuantity: 2,
    onDiscountMint: () => assert.fail('A new discount requires another click'),
    stripePaymentVisible: true, stripePaymentUnitAmountCents: 1000,
    onStripePaymentClick: () => assert.fail('Checkout must stay blocked during a pending mint'),
  });
  const view = render(createElement(MintPanel, props));
  const mint = view.getByRole('button', { name: /^Mint\s*1 pack\s*1 SOL$/ });
  mint.focus();
  await act(async () => { fireEvent.click(mint); });
  mint.blur();
  assert.ok(document.activeElement === document.body);
  view.rerender(createElement(MintPanel, { ...props, actionsBlocked: true, walletActionBusy: true, discountChecking: true }));
  assert.equal(view.getByRole('button', { name: /^Mint\s*1 pack\s*1 SOL$/ }), mint);
  assert.ok(mint.hasAttribute('disabled'));
  assert.ok(view.getByRole('button', { name: /Checkout/ }).hasAttribute('disabled'));
  assert.ok(view.getByRole('slider').hasAttribute('disabled'));
  view.rerender(createElement(MintPanel, { ...props, discountAvailable: true }));
  assert.equal(view.getByRole('button', { name: /Mint with discount for 0\.5 SOL/ }), mint);
  assert.equal(document.activeElement, mint);
});

test('orders above the wallet limit can mint at regular price while discount checks are pending', async () => {
  const actions: string[] = [];
  const props = panelProps({
    discountMaxQuantity: 1,
    onMint: quantity => { actions.push(`mint ${quantity}`); },
  });
  const view = render(createElement(MintPanel, { ...props, discountChecking: true }));
  const slider = view.getByRole('slider');
  fireEvent.change(slider, { target: { value: '2' } });
  const mint = () => fireEvent.click(view.getByRole('button', { name: /Mint.*2 SOL/ }));
  await act(async () => { mint(); });
  fireEvent.change(slider, { target: { value: '1' } });
  assert.ok(view.getByRole('button', { name: /^Mint\s*1 pack\s*1 SOL$/ }).hasAttribute('disabled'));
  assert.deepEqual(actions, ['mint 2']);
});

test('minting switches between discounted and regular prices as quantity and allowance change', async () => {
  const discounted: number[] = [];
  const regular: number[] = [];
  const props = panelProps({
    dropId: 'mi_note_cards',
    discountAvailable: true,
    discountPriceSol: 0.5,
    discountMaxQuantity: 2,
    onDiscountMint: (quantity) => { discounted.push(quantity); },
    onMint: (quantity) => { regular.push(quantity); },
  });
  const view = render(createElement(MintPanel, props));
  const quantity = view.getByRole('slider', { name: 'Mint quantity' });

  fireEvent.change(quantity, { target: { value: '2' } });
  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: 'Mint with discount for 1 SOL. Regular price 2 SOL. 2 packs (4 cards).' }));
  });
  fireEvent.change(quantity, { target: { value: '3' } });
  assert.equal(view.queryByRole('button', { name: /Mint with discount/ }), null);
  const regularMint = view.getByRole('button', { name: /Mint/ });
  assert.match(regularMint.textContent!, /3 packs.*3 SOL/);
  await act(async () => { fireEvent.click(regularMint); });

  fireEvent.change(quantity, { target: { value: '1' } });
  assert.ok(view.getByRole('button', { name: 'Mint with discount for 0.5 SOL. Regular price 1 SOL. 1 pack (2 cards).' }));
  view.rerender(createElement(MintPanel, { ...props, discountMaxQuantity: 0 }));
  assert.equal(view.queryByRole('button', { name: /Mint with discount/ }), null);
  await act(async () => { fireEvent.click(view.getByRole('button', { name: /Mint/ })); });
  assert.deepEqual(discounted, [2]);
  assert.deepEqual(regular, [3, 1]);
});

test('both payment methods require an available size and submit the selected variant', async () => {
  const mints: Array<[number, string | undefined]> = [];
  const payments: Array<[number, string | undefined]> = [];
  const props = sizedPanelProps({
    stats: {
      minted: 5, total: 15, remaining: 10, maxPerTx: 5,
      mintSelectionAvailability: { L: 5, XL: 5, '2XL': 0 },
    },
    onMint: (quantity, size) => { mints.push([quantity, size]); },
    stripePaymentVisible: true,
    stripePaymentUnitAmountCents: 10_000,
    onStripePaymentClick: (quantity, size) => { payments.push([quantity, size]); },
  });
  const view = render(createElement(MintPanel, props));
  assert.equal(view.queryByRole('slider'), null);
  const submitBoth = async () => {
    await act(async () => { fireEvent.click(view.getByRole('button', { name: /Mint/ })); });
    await act(async () => { fireEvent.click(view.getByRole('button', { name: /Checkout/ })); });
  };
  await submitBoth();
  assert.deepEqual(mints, []);
  assert.deepEqual(payments, []);
  const unavailableSize = view.getByRole('radio', { name: '2XL' }) as HTMLButtonElement;
  assert.equal(unavailableSize.disabled, true);
  fireEvent.click(unavailableSize);
  assert.equal(unavailableSize.getAttribute('aria-checked'), 'false');

  fireEvent.click(view.getByRole('radio', { name: 'L' }));
  fireEvent.click(view.getByRole('radio', { name: 'L' }));
  assert.equal(view.getByRole('radio', { name: 'L' }).getAttribute('aria-checked'), 'false');
  fireEvent.click(view.getByRole('radio', { name: 'XL' }));
  await submitBoth();
  assert.deepEqual(mints, [[1, 'XL']]);
  assert.deepEqual(payments, [[1, 'XL']]);

  view.rerender(createElement(MintPanel, {
    ...props,
    stats: { ...props.stats!, mintSelectionAvailability: { L: 5, XL: 0, '2XL': 0 } },
  }));
  assert.equal(view.getByRole('radio', { name: 'XL' }).getAttribute('aria-checked'), 'false');
  await submitBoth();
  assert.deepEqual(mints, [[1, 'XL']]);
  assert.deepEqual(payments, [[1, 'XL']]);
});

test('size selection resets after a successful mint or after leaving size selection', () => {
  const props = sizedPanelProps();
  const view = render(createElement(MintPanel, props));
  const large = () => view.getByRole('radio', { name: 'L' });
  assert.equal((large() as HTMLButtonElement).disabled, false);
  fireEvent.click(large());
  assert.equal(large().getAttribute('aria-checked'), 'true');

  view.rerender(createElement(MintPanel, { ...props, successfulMintToken: 1 }));
  assert.equal(large().getAttribute('aria-checked'), 'false');
  fireEvent.click(large());
  view.rerender(createElement(MintPanel, { ...props, successfulMintToken: 1 }));
  assert.equal(large().getAttribute('aria-checked'), 'true');
  view.rerender(createElement(MintPanel, { ...props, successfulMintToken: 1, mintSelection: undefined }));
  assert.equal(view.queryByRole('radiogroup'), null);
  view.rerender(createElement(MintPanel, { ...props, successfulMintToken: 1 }));
  assert.equal(large().getAttribute('aria-checked'), 'false');
});

test('quantity clamps to refreshed limits and resets only when the successful mint token changes', async () => {
  const minted: number[] = [];
  const props = panelProps({ onMint: (quantity) => { minted.push(quantity); } });
  const view = render(createElement(MintPanel, props));
  const quantity = view.getByRole('slider', { name: 'Mint quantity' }) as HTMLInputElement;
  fireEvent.change(quantity, { target: { value: '5' } });
  const refreshed = { ...props, stats: { minted: 12, total: 15, remaining: 3, maxPerTx: 4 } };
  view.rerender(createElement(MintPanel, refreshed));
  assert.equal(quantity.value, '3');
  assert.equal(quantity.max, '3');
  await act(async () => { fireEvent.click(view.getByRole('button', { name: /Mint/ })); });
  assert.deepEqual(minted, [3]);

  view.rerender(createElement(MintPanel, { ...refreshed, stats: { ...refreshed.stats, maxPerTx: 2 } }));
  assert.equal(quantity.value, '2');
  assert.equal(quantity.max, '2');
  view.rerender(createElement(MintPanel, { ...refreshed, successfulMintToken: 1 }));
  assert.equal(quantity.value, '1');
  fireEvent.change(quantity, { target: { value: '2' } });
  view.rerender(createElement(MintPanel, { ...refreshed, successfulMintToken: 1 }));
  assert.equal(quantity.value, '2');
  view.rerender(createElement(MintPanel, { ...refreshed, successfulMintToken: 2 }));
  assert.equal(quantity.value, '1');
});

test('Stripe displays quantity totals from cents and falls back to the supplied price label', () => {
  const props = panelProps({
    stripePaymentVisible: true,
    onStripePaymentClick: () => undefined,
    stripePaymentUnitAmountCents: 1234,
    stripePaymentPriceLabel: '  from $12  ',
  });
  const view = render(createElement(MintPanel, props));
  const quantity = view.getByRole('slider', { name: 'Mint quantity' });
  fireEvent.change(quantity, { target: { value: '3' } });
  assert.ok(view.getByRole('button', { name: /^Checkout\s*\$37\.02$/ }));
  view.rerender(createElement(MintPanel, { ...props, stripePaymentUnitAmountCents: undefined }));
  assert.ok(view.getByRole('button', { name: /^Checkout\s*from \$12 x 3$/ }));
  fireEvent.change(quantity, { target: { value: '1' } });
  assert.ok(view.getByRole('button', { name: /^Checkout\s*from \$12$/ }));
  view.rerender(createElement(MintPanel, { ...props, stripePaymentUnitAmountCents: 0 }));
  assert.ok(view.getByRole('button', { name: /^Checkout\s*\$0\.00$/ }));
  view.rerender(createElement(MintPanel, {
    ...props, stripePaymentUnitAmountCents: undefined, stripePaymentPriceLabel: ' ',
  }));
  assert.equal(view.queryByRole('button', { name: /Checkout/ }), null);
});

test('regular mint loading presentation continues to follow the parent busy prop', async () => {
  let finishMint!: () => void;
  const pendingMint = new Promise<void>((resolve) => { finishMint = resolve; });
  const props = panelProps({
    onMint: () => pendingMint,
    stripePaymentVisible: true,
    stripePaymentUnitAmountCents: 1000,
    onStripePaymentClick: () => undefined,
  });
  const view = render(createElement(MintPanel, props));
  const mint = view.getByRole('button', { name: /Mint/ }) as HTMLButtonElement;
  const checkout = view.getByRole('button', { name: /Checkout/ }) as HTMLButtonElement;
  const quantity = view.getByRole('slider', { name: 'Mint quantity' }) as HTMLInputElement;
  fireEvent.click(mint);
  assert.match(mint.textContent!, /Mint.*1 pack.*1 SOL/);
  assert.equal(mint.disabled, false);
  assert.equal(checkout.disabled, false);
  assert.equal(quantity.disabled, false);

  view.rerender(createElement(MintPanel, { ...props, busy: true }));
  assert.equal(mint.textContent, 'Minting…');
  assert.equal(mint.disabled, true);
  assert.equal(checkout.disabled, true);
  assert.equal(quantity.disabled, true);
  await act(async () => finishMint());
  assert.equal(mint.textContent, 'Minting…');
  assert.equal(mint.disabled, true);

  view.rerender(createElement(MintPanel, props));
  assert.match(mint.textContent!, /Mint.*1 pack.*1 SOL/);
  assert.equal(mint.disabled, false);
  assert.equal(checkout.disabled, false);
  assert.equal(quantity.disabled, false);
});

test('pending discount mint blocks both payment methods and releases controls after an error', async () => {
  const errors: string[] = [];
  let discountCalls = 0;
  let rejectMint!: (error: Error) => void;
  const pendingMint = new Promise<void>((_resolve, reject) => { rejectMint = reject; });
  const view = render(createElement(MintPanel, panelProps({
    discountAvailable: true,
    discountPriceSol: 0.5,
    onDiscountMint: () => { discountCalls += 1; return pendingMint; },
    onMint: () => assert.fail('A discounted mint must use the discount action'),
    stripePaymentVisible: true,
    stripePaymentUnitAmountCents: 1000,
    onStripePaymentClick: () => assert.fail('Checkout must stay blocked while minting'),
    onError: (message) => { errors.push(message); },
  })));
  const mint = view.getByRole('button', { name: /Mint with discount/ }) as HTMLButtonElement;
  const checkout = view.getByRole('button', { name: /Checkout/ }) as HTMLButtonElement;
  const quantity = view.getByRole('slider', { name: 'Mint quantity' }) as HTMLInputElement;
  fireEvent.click(mint);
  assert.equal(mint.disabled, true);
  assert.equal(checkout.disabled, true);
  assert.equal(quantity.disabled, true);
  assert.match(mint.textContent!, /Minting…/);
  fireEvent.click(mint);
  fireEvent.click(checkout);
  assert.equal(discountCalls, 1);
  await act(async () => rejectMint(new Error('Wallet declined the mint')));
  assert.deepEqual(errors, ['Wallet declined the mint']);
  assert.equal(mint.disabled, false);
  assert.equal(checkout.disabled, false);
  assert.equal(quantity.disabled, false);
});

test('pending Stripe checkout blocks minting and reports a fallback error before allowing retry', async () => {
  const errors: string[] = [];
  let paymentCalls = 0;
  let rejectPayment!: (error: unknown) => void;
  const pendingPayment = new Promise<void>((_resolve, reject) => { rejectPayment = reject; });
  const view = render(createElement(MintPanel, panelProps({
    onMint: () => assert.fail('Minting must stay blocked while opening Stripe'),
    stripePaymentVisible: true,
    stripePaymentUnitAmountCents: 1000,
    onStripePaymentClick: () => {
      paymentCalls += 1;
      return paymentCalls === 1 ? pendingPayment : Promise.resolve();
    },
    onError: (message) => { errors.push(message); },
  })));
  const mint = view.getByRole('button', { name: /Mint/ }) as HTMLButtonElement;
  const checkout = view.getByRole('button', { name: /Checkout/ }) as HTMLButtonElement;
  const quantity = view.getByRole('slider', { name: 'Mint quantity' }) as HTMLInputElement;
  fireEvent.click(checkout);
  assert.ok(view.getByRole('button', { name: 'Opening Stripe…' }));
  assert.equal(checkout.disabled, true);
  assert.equal(mint.disabled, true);
  assert.equal(quantity.disabled, true);
  fireEvent.click(checkout);
  fireEvent.click(mint);
  assert.equal(paymentCalls, 1);
  await act(async () => rejectPayment({ reason: 'network unavailable' }));
  assert.deepEqual(errors, ['Failed to start Stripe payment']);
  assert.equal(checkout.disabled, false);
  assert.equal(mint.disabled, false);
  assert.equal(quantity.disabled, false);
  await act(async () => { fireEvent.click(checkout); });
  assert.equal(paymentCalls, 2);
  assert.equal(checkout.disabled, false);
});

test('drop title and accessible X profile stay grouped separately from availability', () => {
  const view = render(createElement(MintPanel, stripeOnlyProps({ stats: { minted: 6, total: 15, remaining: 9, maxPerTx: 1 } })));
  const title = view.getByText('Card NFT Binder');
  const profile = view.getByRole('link', { name: 'Open @bis__cut on X' });
  assert.equal(profile.getAttribute('href'), 'https://x.com/bis__cut/status/2082471519683326394');
  const titleGroup = title.closest('.mint-panel__price');
  assert.ok(titleGroup);
  assert.ok(titleGroup.contains(profile));
  const availability = view.container.querySelector('.mint-panel__availability');
  assert.equal(availability?.textContent, '09 / 15 left');
  assert.equal(titleGroup.contains(availability), false);
});

test('announcements expose their profile and notification action without purchase props or controls', () => {
  let notifications = 0;
  const view = render(createElement(MintPanel, {
    mode: 'announcement',
    title: 'Clear Cards',
    dropId: 'clear_cards',
    terminalAction: {
      statusText: 'Soon',
      buttonText: 'Notify Me',
      onClick: () => { notifications += 1; },
    },
  }));
  assert.ok(view.getByText('Clear Cards'));
  assert.equal(view.getByRole('link', { name: 'Open @gucci4mycat on X' }).getAttribute('href'), 'https://x.com/gucci4mycat');
  assert.ok(view.getByText('Soon'));
  assert.equal(view.container.querySelector('form'), null);
  assert.equal(view.queryByRole('slider'), null);
  assert.equal(view.queryByRole('button', { name: /Mint|Checkout/ }), null);
  fireEvent.click(view.getByRole('button', { name: 'Notify Me' }));
  assert.equal(notifications, 1);
});

test('Stripe-only single-item panels submit checkout once and block repeat clicks while pending', async () => {
  const payments: number[] = [];
  let finishPayment!: () => void;
  const payment = new Promise<void>((resolve) => { finishPayment = resolve; });
  const view = render(createElement(MintPanel, stripeOnlyProps({
    onStripePaymentClick: (quantity) => { payments.push(quantity); return payment; },
    onMint: () => assert.fail('Stripe-only checkout must not mint with SOL'),
  })));
  const checkout = view.getByRole('button', { name: /Checkout/ }) as HTMLButtonElement;
  assert.match(checkout.textContent!, /\$100\.00/);
  assert.equal(view.queryByRole('slider'), null);
  assert.equal(view.queryByRole('button', { name: /Mint/ }), null);
  assert.equal(checkout.disabled, false);

  fireEvent.click(checkout);
  assert.equal(checkout.disabled, true);
  fireEvent.click(checkout);
  assert.deepEqual(payments, [1]);
  await act(async () => finishPayment());
  assert.equal(checkout.disabled, false);
});

test('blocked purchase actions disable mint and Stripe without showing payment progress', () => {
  const props = panelProps({
    actionsBlocked: true,
    onMint: () => assert.fail('Blocked mint must not start'),
    onStripePaymentClick: () => assert.fail('Blocked checkout must not start'),
    stripePaymentVisible: true,
    stripePaymentUnitAmountCents: 10_000,
  });
  const view = render(createElement(MintPanel, props));
  const checkout = view.getByRole('button', { name: /Checkout/ }) as HTMLButtonElement;
  const mint = view.getByRole('button', { name: /Mint/ }) as HTMLButtonElement;
  assert.equal(checkout.disabled, true);
  assert.equal(mint.disabled, true);
  assert.doesNotMatch(checkout.textContent!, /Opening Stripe/);
  assert.doesNotMatch(mint.textContent!, /Minting/);
  fireEvent.click(checkout);
  fireEvent.click(mint);
  view.rerender(createElement(MintPanel, { ...props, actionsBlocked: false }));
  assert.equal(checkout.disabled, false);
  assert.equal(mint.disabled, false);
});

test('Stripe-only drops poll mint progress unless they are forced sold out', () => {
  assert.equal(
    shouldFetchMintProgress({
      salesMode: 'stripe_receipt_only',
      forceSoldOut: false,
    }),
    true,
  );
  assert.equal(
    shouldFetchMintProgress({
      salesMode: 'stripe_receipt_only',
      forceSoldOut: true,
    }),
    false,
  );
  assert.equal(shouldFetchMintProgress(null), false);
});

test('Stripe checkout disappears when refreshed mint progress reaches zero remaining', () => {
  const props = stripeOnlyProps();
  const view = render(createElement(MintPanel, props));
  assert.ok(view.getByRole('button', { name: /Checkout/ }));
  view.rerender(createElement(MintPanel, {
    ...props,
    stats: { minted: 15, total: 15, remaining: 0, maxPerTx: 1 },
  }));
  assert.ok(view.getByText('Minted Out'));
  assert.ok(view.getByRole('link', { name: 'Open @bis__cut on X' }));
  assert.equal(view.queryByRole('button', { name: /Checkout/ }), null);
});

for (const soldOut of [false, true]) {
  test(`switching directly to ${soldOut ? 'a sold-out' : 'an active'} drop clears the previous checkout`, async () => {
    const payment = Promise.withResolvers<void>();
    const view = render(createElement(MintPanel, stripeOnlyProps({ onStripePaymentClick: () => payment.promise })));
    fireEvent.click(view.getByRole('button', { name: /Checkout/ }));
    assert.ok(view.getByRole('button', { name: 'Opening Stripe…' }));

    view.rerender(createElement(MintPanel, panelProps({
      dropId: 'card_nft_2',
      stats: { minted: soldOut ? 15 : 0, total: 15, remaining: soldOut ? 0 : 15, maxPerTx: 5 },
    })));
    assert.equal(view.queryAllByRole('button', { name: /Stripe|Checkout/ }).length, 0);
    if (soldOut) {
      assert.ok(view.getByText('Minted Out'));
      assert.ok(view.getByRole('link', { name: 'Magic Eden' }));
    } else {
      assert.equal(view.getByRole('button', { name: /Mint/ }).hasAttribute('disabled'), false);
    }
    await act(async () => payment.resolve());
  });
}

test('a stalled Stripe redirect can still be stopped after the last item sells out', () => {
  let stops = 0;
  const pending = stripeOnlyProps({
    stats: { minted: 14, total: 15, remaining: 1, maxPerTx: 1 },
    stripePaymentBusy: true,
    stopStripeRedirect: () => { stops += 1; },
  });
  const view = render(createElement(MintPanel, pending));
  assert.ok(view.getByRole('button', { name: 'Stop waiting' }));

  const soldOut = { ...pending, stats: { minted: 15, total: 15, remaining: 0, maxPerTx: 1 } };
  view.rerender(createElement(MintPanel, soldOut));
  fireEvent.click(view.getByRole('button', { name: 'Stop waiting' }));
  assert.equal(stops, 1);

  view.rerender(createElement(MintPanel, { ...soldOut, stripePaymentBusy: false, stopStripeRedirect: undefined }));
  assert.equal(view.queryByRole('button', { name: /Stop waiting|Checkout/ }), null);
  assert.ok(view.getByText('Minted Out'));
  assert.ok(view.getByRole('link', { name: 'Magic Eden' }));
});

test('sold-out shared receipt-pool drops offer next-drop notifications', () => {
  let notifications = 0;
  const view = render(createElement(MintPanel, stripeOnlyProps({
    stats: { minted: 15, total: 15, remaining: 0, maxPerTx: 1 },
    receiptPoolId: 'mons_shop_receipts',
    onNotifyNextDrops: () => { notifications += 1; },
  })));
  assert.ok(view.getByText('Sold Out'));
  assert.equal(view.queryByText('Minted Out'), null);
  assert.equal(view.queryByRole('link', { name: /Magic Eden|Tensor/ }), null);
  assert.equal(view.queryByRole('button', { name: /Checkout/ }), null);
  fireEvent.click(view.getByRole('button', { name: 'Notify me' }));
  assert.equal(notifications, 1);
});

test('sold-out Card NFT 2 keeps all three marketplaces in its responsive row', () => {
  const view = render(createElement(MintPanel, panelProps({
    stats: { minted: 100, total: 100, remaining: 0, maxPerTx: 1 },
    title: 'Card NFT 2',
    dropId: 'card_nft_2',
    maxSupply: 100,
    maxPerTx: 1,
  })));
  const row = view.getByRole('link', { name: 'Magic Eden' }).closest('.mint-panel__terminal-buttons--triple');
  assert.ok(row);
  assert.deepEqual(within(row as HTMLElement).getAllByRole('link').map((link) => link.textContent), ['Magic Eden', 'Tensor', 'OpenSea']);
  assert.equal(within(row as HTMLElement).getByRole('link', { name: 'OpenSea' }).getAttribute('href'), 'https://opensea.io/collection/cardnft2');
});
