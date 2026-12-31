import { Component, useLayoutEffect, useState, type ReactNode, type RefObject } from 'react';
import { dropPolicy } from '../config/dropsExtraContent';
import { restoreViewportScrollPosition } from '../lib/viewportScroll';
import type { InventoryItem } from '../types';

export const INVENTORY_WINDOW_THRESHOLD = 64;
const BUFFER_ROWS = 2;

function tileRatio(item: InventoryItem) {
  return item.kind === 'certificate' ? dropPolicy(item.dropId).certificates?.inventoryAspectRatio || 1 : 1;
}

function gridRows(items: InventoryItem[], widths: number[], gap: number) {
  const columns = widths.length;
  const rowCount = Math.ceil(items.length / columns);
  const squareHeight = Math.max(...widths);
  const offsets = [0];
  if (items.some(item => tileRatio(item) !== 1)) {
    for (let start = 0; start < items.length; start += columns) {
      let height = 0;
      for (let column = 0; column < columns && start + column < items.length; column++) {
        height = Math.max(height, widths[column] / tileRatio(items[start + column]));
      }
      offsets.push(offsets[offsets.length - 1] + height + gap);
    }
  }

  const offset = (row: number) => offsets[row] ?? row * (squareHeight + gap);
  function rowAt(y: number) {
    if (offsets.length === 1) return Math.floor(y / (squareHeight + gap));
    let low = 0;
    let high = rowCount;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (offset(mid + 1) <= y) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  return { columns, gap, offset, rowAt };
}

type GridWindow = ReturnType<typeof gridRows> & {
  start: number;
  end: number;
  indexes: ReadonlyMap<string, number>;
  refresh: () => void;
};
type UnmeasuredGrid = { retainedIds: string[] };

type AnchorProps = {
  children: ReactNode;
  scope?: string;
  gridRef: RefObject<HTMLElement | null>;
  indexes: ReadonlyMap<string, number>;
  range: GridWindow | UnmeasuredGrid | null;
};
type Anchor = { index: number; top: number };

function medianScrollDelta(deltas: number[]) {
  deltas.sort((a, b) => a - b);
  const lower = deltas[Math.floor((deltas.length - 1) / 2)];
  const upper = deltas[Math.floor(deltas.length / 2)];
  return Math.abs(lower) <= Math.abs(upper) ? lower : upper;
}

export class InventoryScrollAnchor extends Component<AnchorProps, Record<string, never>, Anchor[] | null> {
  private pending: Anchor[] | null = null;

  getSnapshotBeforeUpdate(previous: AnchorProps): Anchor[] | null {
    const { gridRef, indexes, range } = this.props;
    const grid = gridRef.current;
    if (!grid || previous.scope !== this.props.scope || previous.indexes === indexes || (!previous.range && !range) ||
      grid.closest('[inert]') || document.documentElement.classList.contains('overlay-scroll-lock')) return null;
    const header = grid.ownerDocument.querySelector('header.top--fixed:not([hidden])');
    const visibleTop = Math.max(0, header?.getBoundingClientRect().bottom ?? 0);
    const bounds = grid.getBoundingClientRect();
    if (bounds.top >= window.innerHeight || bounds.bottom <= visibleTop || visibleTop >= window.innerHeight) return null;
    const preserveRows = bounds.top <= visibleTop;
    const focused = grid.ownerDocument.activeElement;
    if (!preserveRows && !grid.contains(focused)) return null;
    const anchors: Anchor[] = [];
    for (const tile of grid.querySelectorAll<HTMLElement>('[data-inventory-id]')) {
      const index = indexes.get(tile.dataset.inventoryId!);
      if (index === undefined) continue;
      const { top, bottom } = tile.getBoundingClientRect();
      if (top >= window.innerHeight) break;
      if (bottom <= visibleTop) continue;
      if (tile.contains(focused)) return [{ index, top }];
      if (preserveRows) anchors.push({ index, top });
    }
    return anchors.length ? anchors : null;
  }

  componentDidUpdate(previous: AnchorProps, _state: unknown, snapshot: Anchor[] | null) {
    const { gridRef, indexes, range } = this.props;
    if (previous.scope !== this.props.scope || previous.indexes !== indexes) this.pending = snapshot;
    const grid = gridRef.current;
    const anchors = this.pending;
    if (!grid || !anchors || (range && ('retainedIds' in range || range.indexes !== indexes))) return;
    this.pending = null;
    const gridTop = grid.getBoundingClientRect().top;
    const deltas = anchors.map(({ index, top }) => {
      const nextTop = range
        ? gridTop + range.offset(Math.floor(index / range.columns))
        : grid.children[index].getBoundingClientRect().top;
      return nextTop - top;
    });
    const delta = medianScrollDelta(deltas);
    if (Math.abs(delta) < 1) return;
    restoreViewportScrollPosition({ left: window.scrollX, top: window.scrollY + delta });
    range?.refresh();
  }

  render() {
    return this.props.children;
  }
}

export function useInventoryWindow(
  gridRef: RefObject<HTMLElement | null>, items: InventoryItem[], showAll: boolean, indexes: ReadonlyMap<string, number>,
) {
  const [range, setRange] = useState<GridWindow | UnmeasuredGrid | null>({ retainedIds: [] });
  useLayoutEffect(() => {
    if (items.length <= INVENTORY_WINDOW_THRESHOLD) {
      setRange(previous => {
        if (previous && 'retainedIds' in previous && previous.retainedIds.length === items.length &&
          items.every((item, index) => item.id === previous.retainedIds[index])) return previous;
        return { retainedIds: items.map(item => item.id) };
      });
      return;
    }
    if (showAll) return;
    const grid = gridRef.current;
    if (!grid) return;
    let frame = 0;
    let rows: ReturnType<typeof gridRows> | undefined;
    let tracks = '';
    const update = () => {
      if (!rows) return;
      const { top } = grid.getBoundingClientRect();
      const start = Math.max(0, rows.rowAt(-top) - BUFFER_ROWS);
      const end = rows.rowAt(window.innerHeight - top) + 1 + BUFFER_ROWS;
      const next = { ...rows, start, end, indexes, refresh: update };
      setRange(previous => previous && 'offset' in previous && previous.offset === next.offset &&
        previous.start === start && previous.end === end
        ? previous : next);
    };
    const measure = () => {
      if (observer && !grid.getBoundingClientRect().width) return;
      const style = window.getComputedStyle(grid);
      const gap = parseFloat(style.rowGap) || 0;
      if (tracks !== style.gridTemplateColumns || rows?.gap !== gap) {
        tracks = style.gridTemplateColumns;
        const widths = tracks.split(/\s+/).map(parseFloat);
        if (!widths.every(width => width > 0)) {
          rows = undefined;
          setRange(null);
          return;
        }
        rows = gridRows(items, widths, gap);
      }
      update();
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    measure();
    observer?.observe(grid);
    observer?.observe(document.body);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', schedule, { passive: true });
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', schedule);
      window.cancelAnimationFrame(frame);
    };
  }, [gridRef, items, showAll, indexes]);
  return !showAll && items.length > INVENTORY_WINDOW_THRESHOLD ? range : null;
}

export function renderInventoryRows(
  range: GridWindow,
  count: number,
  focused: number | undefined,
  pinned: (number | undefined)[],
  canFocus: (index: number) => boolean,
  renderTile: (index: number) => ReactNode,
) {
  const { columns, gap, offset, start, end } = range;
  const total = Math.ceil(count / columns);
  const rows = new Set<number>();
  for (let row = start; row < Math.min(total, end); row++) rows.add(row);
  for (const index of pinned) {
    if (index !== undefined) rows.add(Math.floor(index / columns));
  }
  const keepTabStop = (index: number, step: number) => {
    for (; index >= 0 && index < count; index += step) {
      if (canFocus(index)) {
        rows.add(Math.floor(index / columns));
        return;
      }
    }
  };
  keepTabStop(0, 1);
  keepTabStop(count - 1, -1);
  if (focused !== undefined) {
    rows.add(Math.floor(focused / columns));
    keepTabStop(focused - 1, -1);
    keepTabStop(focused + 1, 1);
  }

  const children: ReactNode[] = [];
  let nextRow = 0;
  for (const row of [...rows].sort((a, b) => a - b).concat(total)) {
    if (row > nextRow) {
      children.push(<div key={`spacer-${nextRow}`} aria-hidden="true"
        style={{ gridColumn: '1 / -1', height: offset(row) - offset(nextRow) - gap }} />);
    }
    for (let i = row * columns; i < Math.min(count, (row + 1) * columns); i++) children.push(renderTile(i));
    nextRow = row + 1;
  }
  return children;
}
