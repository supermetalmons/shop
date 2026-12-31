import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { afterEach, beforeEach } from 'node:test';
import { createElement } from 'react';
import { dropPolicy } from '../../../src/config/dropsExtraContent.ts';
import type { InventoryItem } from '../../../src/types.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

let { dom } = setupFrontendDom();
const { act, cleanup, fireEvent, render } = await import('@testing-library/react');
const { InventoryGrid } = await import('../../../src/components/InventoryGrid.tsx');
dom.window.close();

const itemCount = 300;
const desktopColumns = 4;
const tileSize = 200;
const gap = 16;
const stride = tileSize + gap;
const inventoryCss = readFileSync(new URL('../../../src/styles/inventory.css', import.meta.url), 'utf8');
let gridTop = 0;

beforeEach(() => {
  ({ dom } = setupFrontendDom());
  gridTop = 0;
  window.scrollTo = (x?: number | ScrollToOptions, y?: number) => {
    Object.assign(window, { scrollY: (typeof x === 'number' ? y : x?.top) ?? window.scrollY });
  };
  window.scrollBy = (x?: number | ScrollToOptions, y?: number) =>
    window.scrollTo(0, window.scrollY + (typeof x === 'number' ? y ?? 0 : x?.top ?? 0));
  layoutGrid(desktopColumns, 1024);
});

afterEach(() => { cleanup(); dom.window.close(); });

function layoutGrid(columns: number, innerWidth: number) {
  Object.assign(window, { innerWidth, innerHeight: 480 });
  const style = document.createElement('style');
  style.textContent = `${inventoryCss}
  .inventory {
    display: grid;
    grid-template-columns: ${Array(columns).fill(`${tileSize}px`).join(' ')};
    row-gap: ${gap}px;
    column-gap: ${gap}px;
  }`;
  document.head.append(style);
  HTMLElement.prototype.getBoundingClientRect = function () {
    const grid = this.closest('.inventory');
    if (!grid) return new window.DOMRect();
    const top = gridTop - window.scrollY;
    let mounted = 0;
    let skipped = 0;
    for (const child of grid.children) {
      if (child === this) break;
      if (child.hasAttribute('data-inventory-id')) mounted++;
      else skipped += parseFloat((child as HTMLElement).style.height) + gap;
    }
    if (grid === this) {
      const height = skipped + Math.ceil(mounted / columns) * stride - gap;
      return new window.DOMRect(0, top, columns * stride - gap, Math.max(0, height));
    }
    if (this.dataset.inventoryId) {
      const y = top + skipped + Math.floor(mounted / columns) * stride;
      return new window.DOMRect(mounted % columns * stride, y, tileSize, tileSize);
    }
    return new window.DOMRect();
  };
}

function inventory(initialCount = itemCount) {
  const imageReads = new Set<number>();
  const box = (index: number): InventoryItem => ({
    id: String(index), kind: 'box', dropId: 'mi_note_cards', name: `Box ${index}`,
    get image() {
      imageReads.add(index);
      return `/boxes/${index}.png`;
    },
  });
  const allItems = Array.from({ length: itemCount }, (_, index) => box(index));
  const toggled: string[] = [];
  const onToggle = (id: string) => toggled.push(id);
  type GridOptions = {
    count?: number;
    firstId?: number;
    swapIds?: [number, number];
    busyItemIds?: Set<string>;
    revealSourceId?: string;
  };
  const grid = ({ count = initialCount, firstId = 0, swapIds, ...props }: GridOptions = {}) => {
    const items = !swapIds && firstId === 0 && count === itemCount ? allItems
      : Array.from({ length: count }, (_, i) => allItems[firstId + i] ?? box(firstId + i));
    if (swapIds) {
      const [a, b] = swapIds.map(id => id - firstId);
      [items[a], items[b]] = [items[b], items[a]];
    }
    return createElement(InventoryGrid, { items, selected: new Set(toggled), onToggle, ...props });
  };
  const view = render(grid());
  const tiles = () => [...view.container.querySelectorAll<HTMLElement>('[data-inventory-id]')];
  const tile = (index: number) => view.container.querySelector<HTMLElement>(`[data-inventory-id="${index}"]`);
  return { imageReads, tiles, tile, update: (props?: GridOptions) => view.rerender(grid(props)) };
}

async function scrollToRow(row: number) {
  await act(async () => {
    window.scrollTo(0, row * stride);
    window.dispatchEvent(new window.Event('scroll'));
    await new Promise(resolve => window.requestAnimationFrame(resolve));
  });
}

test('large inventories mount a bounded set of tiles and keep media stable during selection', () => {
  const { imageReads, tiles, tile, update } = inventory();
  assert.ok(tile(0) && tile(11));
  assert.ok(tiles().length < 80);
  assert.ok(imageReads.size >= 12 && imageReads.size < 80);
  imageReads.clear();
  fireEvent.click(tile(1)!);
  update();
  assert.equal(tile(1)?.getAttribute('aria-pressed'), 'true');
  assert.equal(tile(0)?.getAttribute('aria-pressed'), 'false');
  assert.ok(imageReads.size <= 2, `Selection read images for ${imageReads.size} tiles`);
});

test('selectable and revealable figures have accessible names when their images are hidden from screen readers', () => {
  const items = ['One', 'Two'].map((name): InventoryItem => ({
    id: name, name, kind: 'dude', dropId: 'mi_note_cards', image: `/${name}.png`,
  }));
  const view = render(createElement(InventoryGrid, {
    items, selected: new Set<string>(), onToggle() {}, figureMediaMode: 'image',
    pendingRevealIds: new Set(['Two']), onReveal() {},
  }));
  for (const { name } of items) {
    const tile = view.getByRole('button', { name });
    assert.ok(tile.querySelector('img[aria-hidden="true"]'));
  }
});

test('the receipt grid toggle keeps focus while showing all items and returning to windowing', () => {
  const items = Array.from({ length: 100 }, (_, index): InventoryItem => ({
    id: String(index), kind: 'certificate', dropId: 'mi_note_cards', name: `Receipt ${index}`,
  }));
  const view = render(createElement(InventoryGrid, {
    items, interactionMode: 'view-only', onViewItem() {}, className: 'inventory--receipts',
  }));
  const toggle = view.getByRole('button', { name: 'Show all 100 items', expanded: false });
  const count = () => view.container.querySelectorAll('[data-inventory-id]').length;
  assert.ok(count() < items.length);
  act(() => toggle.focus());
  fireEvent.click(toggle);
  assert.equal(count(), items.length);
  assert.ok(view.getByRole('button', { name: 'Show fewer items', expanded: true }) === document.activeElement);
  fireEvent.click(toggle);
  assert.ok(count() < items.length);
  assert.ok(document.activeElement === toggle);
});

test('appending a page keeps visible focus and an offscreen reveal source when windowing starts', () => {
  const { tile, update } = inventory(30);
  update({ revealSourceId: '24' });
  const focused = tile(5)!;
  const source = tile(24)!;
  act(() => focused.focus());
  update({ count: 90, revealSourceId: '24' });
  assert.ok(source.isConnected && tile(24) === source);
  assert.ok(document.activeElement === focused && tile(5) === focused);
});

test('growing past the windowing threshold retains offscreen focus, tab stops and the reveal source', async () => {
  const { tile, tiles, imageReads, update } = inventory(60);
  update({ revealSourceId: '20' });
  const focused = tile(8)!;
  const source = tile(20)!;
  act(() => focused.focus());
  await scrollToRow(11);
  assert.ok(document.activeElement === focused && source.isConnected);
  imageReads.clear();
  update({ count: 120, revealSourceId: '20' });
  assert.ok(document.activeElement === focused && tile(8) === focused);
  assert.equal(tile(7)?.tabIndex, 0);
  assert.equal(tile(9)?.tabIndex, 0);
  assert.ok(tile(20) === source);
  assert.ok(tile(44) && !tile(28));
  assert.ok(tiles().length < 60);
  assert.ok(imageReads.size < 40, `Growing the grid read images for ${imageReads.size} tiles`);
});

test('scrolling a large inventory replaces distant rows and keeps the selected tile mounted', async () => {
  const { tiles, tile, update } = inventory();
  assert.ok(!tile(240));
  const selected = tile(8)!;
  fireEvent.click(selected);
  update();
  await scrollToRow(60);
  assert.ok(tile(240) && tile(251));
  assert.ok(tile(8) === selected);
  assert.ok(!tile(4));
  assert.ok(tiles().length < 80);
  await scrollToRow(0);
  assert.equal(tile(8)?.getAttribute('aria-pressed'), 'true');
  assert.ok(!tile(240));
});

test('prepending a page preserves the visible row offset without anchoring unrelated collections', async () => {
  const { tile, update } = inventory();
  await scrollToRow(30.25);
  const top = tile(124)!.getBoundingClientRect().top;
  update({ firstId: -60, count: itemCount + 60 });
  assert.equal(tile(124)?.getBoundingClientRect().top, top);
  const scroll = window.scrollY;
  update({ firstId: 1000 });
  assert.equal(window.scrollY, scroll);
});

test('a visible focused tile stays in place when it moves apart from its neighbors', async () => {
  const { tile, update } = inventory();
  await scrollToRow(30.25);
  const focused = tile(125)!;
  act(() => focused.focus());
  const top = focused.getBoundingClientRect().top;
  update({ firstId: -60, count: itemCount + 60, swapIds: [125, 8] });
  assert.ok(document.activeElement === focused);
  assert.equal(focused.getBoundingClientRect().top, top);
});

test('a prepend preserves visible focus when the grid starts at the top of the viewport', async () => {
  gridTop = stride;
  const { tile, update } = inventory();
  await scrollToRow(1);
  const focused = tile(4)!;
  act(() => focused.focus());
  update({ firstId: -60, count: itemCount + 60 });
  assert.ok(document.activeElement === focused);
  assert.equal(focused.getBoundingClientRect().top, stride);
});

test('a grid below the top edge follows only a visible focused tile', async () => {
  gridTop = stride + 90;
  const { tile, update } = inventory();
  await scrollToRow(1);
  update({ firstId: -60, count: itemCount + 60 });
  assert.equal(window.scrollY, stride);
  const focused = tile(-56)!;
  act(() => focused.focus());
  const top = focused.getBoundingClientRect().top;
  update({ firstId: -120, count: itemCount + 120 });
  assert.ok(document.activeElement === focused);
  assert.equal(focused.getBoundingClientRect().top, top);
});

for (const hidden of [false, true]) {
  test(`a refresh anchors the ${hidden ? 'focused tile when the header is hidden' : 'visible neighbor when the header covers focus'}`, async () => {
    const header = document.createElement('header');
    header.className = 'top top--fixed top--shop';
    header.hidden = hidden;
    header.getBoundingClientRect = () => hidden ? new window.DOMRect() : new window.DOMRect(0, 0, window.innerWidth, 52);
    document.body.append(header);
    const { tile, update } = inventory();
    await scrollToRow(30.75);
    const focused = tile(120)!;
    act(() => focused.focus());
    const anchor = hidden ? 120 : 124;
    const top = tile(anchor)!.getBoundingClientRect().top;
    update({ swapIds: [120, 240] });
    assert.ok(document.activeElement === focused);
    assert.equal(tile(anchor)?.getBoundingClientRect().top, top);
  });
}

test('a prepend keeps neighboring tiles in place when the first full tile swaps with a focused offscreen tile', async () => {
  const { tile, update } = inventory();
  act(() => tile(8)!.focus());
  await scrollToRow(30.25);
  const top = tile(125)!.getBoundingClientRect().top;
  update({ firstId: -60, count: itemCount + 60, swapIds: [124, 8] });
  assert.equal(tile(125)?.getBoundingClientRect().top, top);
  assert.ok(document.activeElement === tile(8));
});

test('prepending items to a grid below the viewport does not scroll the page', async () => {
  gridTop = 1200;
  const { update } = inventory();
  await scrollToRow(1);
  update({ firstId: -60, count: itemCount + 60 });
  assert.equal(window.scrollY, stride);
});

test('an active reveal retains its source element until it is replaced or cleared', async () => {
  const { tile, update } = inventory();
  const source = tile(8);
  assert.ok(source);
  update({ revealSourceId: '8' });
  await scrollToRow(60);
  assert.ok(tile(8) === source && !tile(12));
  update({ revealSourceId: '12' });
  assert.ok(!source.isConnected && !tile(8));
  assert.ok(tile(12));
  update();
  assert.ok(!tile(12) && tile(240));
});

test('changing the column count while scrolled updates the visible row without another scroll', async () => {
  const { tile, tiles } = inventory();
  await scrollToRow(60);
  assert.ok(tile(240) && !tile(180));
  layoutGrid(3, 680);
  act(() => window.dispatchEvent(new window.Event('resize')));
  assert.ok(tile(180) && tile(188));
  assert.ok(!tile(240));
  assert.ok(tiles().length < 80);
});

for (const ratio of [undefined, 0.8, 1.25]) {
  test(`receipt tiles and skipped rows use the same ${ratio ?? 'default'} aspect ratio without a custom class`, t => {
    const policy = dropPolicy('mi_note_cards');
    t.mock.property(policy, 'certificates', { ...policy.certificates, inventoryAspectRatio: ratio });
    const items = Array.from({ length: itemCount }, (_, index): InventoryItem => ({
      id: String(index), kind: 'certificate', dropId: 'mi_note_cards', name: `Receipt ${index}`,
    }));
    const { container } = render(createElement(InventoryGrid, {
      items, interactionMode: 'view-only', onViewItem: () => {}, className: 'inventory--receipts',
    }));
    const tiles = container.querySelectorAll('article');
    const renderedRatio = parseFloat(window.getComputedStyle(tiles[0]).aspectRatio);
    assert.equal(renderedRatio, ratio ?? 1);
    const skippedRows = (itemCount - tiles.length) / desktopColumns;
    assert.ok(skippedRows > 0);
    const spacer = container.querySelector<HTMLElement>('.inventory > [aria-hidden="true"]')!;
    const reservedHeight = (parseFloat(spacer.style.height) + gap) / skippedRows - gap;
    assert.ok(Math.abs(reservedHeight - tileSize / renderedRatio) < 0.01);
  });
}

test('receipt rows reserve space for the tallest item when scrolling past mixed shapes', async () => {
  const items = Array.from({ length: itemCount }, (_, index): InventoryItem => ({
    id: String(index), kind: 'certificate', name: `Receipt ${index}`,
    dropId: index % desktopColumns < 2 ? 'drifella_shirt_devnet' : 'mi_note_cards',
  }));
  const { container } = render(createElement(InventoryGrid, {
    items, interactionMode: 'view-only', onViewItem: () => {}, className: 'inventory--receipts',
  }));
  const rowHeight = tileSize * 1006 / 932;
  const first = container.querySelector<HTMLElement>('[data-inventory-id="0"]')!;
  assert.equal(Number(first.style.getPropertyValue('--receipt-aspect')), 932 / 1006);
  await scrollToRow(65);
  const visibleRow = Math.floor(65 * stride / (rowHeight + gap));
  assert.ok(container.querySelector(`[data-inventory-id="${visibleRow * desktopColumns}"]`));
  const grid = container.querySelector<HTMLElement>('.inventory')!;
  const mountedRows = grid.querySelectorAll('article').length / desktopColumns;
  assert.ok(mountedRows < 20);
  const spacers = [...grid.querySelectorAll<HTMLElement>(':scope > [aria-hidden="true"]')];
  const height = mountedRows * (rowHeight + gap) + spacers.reduce((sum, spacer) => sum + parseFloat(spacer.style.height) + gap, 0);
  assert.ok(Math.abs(height - itemCount / desktopColumns * (rowHeight + gap)) < 1);
});

test('focused tiles keep the next available tab stop across unmounted rows and busy items', async () => {
  const { tiles, tile, update } = inventory();
  const firstMissing = tiles().findIndex((element, index) => Number(element.dataset.inventoryId) !== index);
  assert.ok(firstMissing > 0);
  const nextIndex = firstMissing + desktopColumns;
  update({ busyItemIds: new Set(Array.from({ length: desktopColumns }, (_, index) => String(firstMissing + index))) });
  const last = tile(firstMissing - 1)!;
  assert.ok(!tile(nextIndex));
  act(() => last.focus());
  assert.equal(tile(nextIndex)?.tabIndex, 0);
  await scrollToRow(60);
  assert.ok(tile(240));
  assert.ok(last.isConnected && document.activeElement === last);
  assert.equal(tile(nextIndex)?.tabIndex, 0);
  act(() => tile(nextIndex)!.focus());
  assert.equal(tile(firstMissing - 1)?.tabIndex, 0);
  assert.ok(tiles().length < 80);
});
