import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FrontendDeploymentConfig } from '../config/deployment';
import type { FulfillmentOrder } from '../types';
import {
  loadFigureMetadataBatch,
  type FigureMetadataRecord,
  type FigureMetadataTarget,
} from '../lib/figureMetadata';
import {
  buildFulfillmentAddressExport,
  buildFulfillmentCardClaimSecretCodeExportEntry,
  buildFulfillmentExportFilename,
  buildFulfillmentOrdersExport,
  buildFulfillmentSecretCodeExportEntry,
  buildFulfillmentSecretCodeExportEntries,
  countFulfillmentSecretCodeExportEntries,
  exportableBoxSecretCode,
  exportableCardClaimSecretCode,
  type FulfillmentExportFilenameKind,
} from '../lib/fulfillmentExports';
import type { FulfillmentOrderVisibilityFilter } from '../lib/fulfillmentOrderVisibility';
import {
  buildSecretCodePngBlob,
  buildSecretCodesZipBlob,
  downloadBlobFile,
  downloadJsonFile,
} from './exportFiles';
import { collectFulfillmentFigureMetadataTargets, mergeFigureMetadataRecords } from './figureMetadata';
import { loadAllFulfillmentOrders } from './orderPages';
import { fulfillmentOrderKey } from './orders';
import { loadEthereumFulfillmentPreview } from './EthereumFulfillmentCard';
import { isDmxStripeDropId } from '../../shared/ethereum/dmxStripe';
import { raceWithSignal } from '../../shared/raceWithSignal';

const defaultFulfillmentExportDependencies = {
  loadAllFulfillmentOrders,
  loadFigureMetadataBatch,
  buildSecretCodePngBlob,
  buildSecretCodesZipBlob,
  downloadBlobFile,
  downloadJsonFile,
};

export type FulfillmentSecretCodeDownloadTarget =
  | { kind: 'box'; index: number }
  | { kind: 'card-claim'; index: number };

type FulfillmentExportsOptions = {
  displayedOrders: FulfillmentOrder[];
  selectedDropId: string;
  selectedDropIds: readonly string[];
  scopeVersion: number;
  isCurrentScope: () => boolean;
  orderVisibilityFilter: FulfillmentOrderVisibilityFilter;
  dropById: ReadonlyMap<string, FrontendDeploymentConfig>;
  figureMetadataByKey: Record<string, FigureMetadataRecord>;
  fulfillmentFigureMetadataTargets: FigureMetadataTarget[];
  statusPending: boolean;
  onMenuClose: () => void;
};

type ExportProgress =
  | { stage: 'png' }
  | { stage: 'reading'; count: number }
  | { stage: 'zip'; count: number; percent: number }
  | { stage: 'part'; count: number; part: number; first: number; last: number; save: () => void };

function ethereumPreviewScope(order: FulfillmentOrder) {
  const transaction = order.ethereumTransaction;
  return transaction ? `${transaction.chainId}:${transaction.hash}` : fulfillmentOrderKey(order);
}

export function useFulfillmentExports({
  displayedOrders,
  selectedDropId,
  selectedDropIds,
  scopeVersion,
  isCurrentScope,
  orderVisibilityFilter,
  dropById,
  figureMetadataByKey,
  fulfillmentFigureMetadataTargets,
  statusPending,
  onMenuClose,
}: FulfillmentExportsOptions, dependencies = defaultFulfillmentExportDependencies) {
  const active = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const displayedSecretCodeCount = useMemo(
    () => countFulfillmentSecretCodeExportEntries(displayedOrders), [displayedOrders],
  );

  function cancelExport() {
    active.current?.abort();
    active.current = null;
    setProgress(null);
  }

  useLayoutEffect(() => {
    setProgress(null);
    setNotice('');
    setError(null);
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [scopeVersion, selectedDropId, orderVisibilityFilter]);

  async function runExport(initial: ExportProgress, run: (signal: AbortSignal) => Promise<void>) {
    if (statusPending || active.current || !isCurrentScope()) return;
    const controller = new AbortController();
    active.current = controller;
    setProgress(initial);
    setNotice('');
    setError(null);
    try {
      await run(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted && isCurrentScope()) {
        setError(cause instanceof Error ? cause.message : 'Export failed. Please try again.');
      }
      controller.abort();
    } finally {
      if (active.current === controller) {
        active.current = null;
        setProgress(null);
      }
    }
  }

  async function codeOptions(targets: FigureMetadataTarget[], signal: AbortSignal) {
    const records = targets.length ? await dependencies.loadFigureMetadataBatch(targets, signal) : [];
    return {
      dropById,
      figureMetadataByKey: mergeFigureMetadataRecords(figureMetadataByKey, records),
      ethereumClaimOrigin: window.location.origin,
    };
  }

  async function downloadSecretCodePng(order: FulfillmentOrder, target: FulfillmentSecretCodeDownloadTarget) {
    if (isDmxStripeDropId(order.dropId)) return;
    let figureIds: number[];
    if (target.kind === 'box') {
      const box = order.boxes[target.index];
      if (!box || !exportableBoxSecretCode(box)) return;
      figureIds = box.dudeIds;
    } else {
      const claim = order.cardClaims[target.index];
      if (!claim || !exportableCardClaimSecretCode(claim)) return;
      figureIds = [claim.figureId];
    }

    await runExport({ stage: 'png' }, async (signal) => {
      const drop = dropById.get(order.dropId);
      const options = await codeOptions(drop
        ? collectFulfillmentFigureMetadataTargets({ entries: [{ drop, figureIds }], figureMetadataByKey })
        : [], signal);
      if (signal.aborted || !isCurrentScope()) return;
      const entry = target.kind === 'box'
        ? buildFulfillmentSecretCodeExportEntry({ order, boxIndex: target.index, options })
        : buildFulfillmentCardClaimSecretCodeExportEntry({ order, cardClaimIndex: target.index, options });
      if (!entry) throw new Error('Secret code unavailable');
      if (order.dropId === '111k_devnet' && entry.boxId) {
        const src = await loadEthereumFulfillmentPreview('crate_receipt', entry.boxId, ethereumPreviewScope(order), signal);
        if (signal.aborted || !isCurrentScope()) return;
        entry.previewImages = [{ src }];
      }
      const png = await dependencies.buildSecretCodePngBlob(entry, signal);
      if (!signal.aborted && isCurrentScope()) dependencies.downloadBlobFile(entry.filename, png);
    });
  }

  function codeTargets(orders: FulfillmentOrder[]) {
    const entries = orders.flatMap(order => {
      const drop = dropById.get(order.dropId);
      if (!drop) return [];
      const figureIds = [
        ...order.boxes.flatMap(box => exportableBoxSecretCode(box) ? box.dudeIds : []),
        ...order.cardClaims.filter(exportableCardClaimSecretCode).map(claim => claim.figureId),
      ];
      return [{ drop, figureIds }];
    });
    return collectFulfillmentFigureMetadataTargets({ entries, figureMetadataByKey });
  }

  async function downloadZip(orders: FulfillmentOrder[], targets: FigureMetadataTarget[], count: number, filename: string, signal: AbortSignal) {
    let percent = -1;
    const report = (value: number) => {
      const rounded = Math.max(0, Math.min(100, Math.round(value)));
      if (rounded === percent || signal.aborted || !isCurrentScope()) return;
      percent = rounded;
      setProgress({ stage: 'zip', count, percent });
    };
    report(0);
    const options = await codeOptions(targets, signal);
    signal.throwIfAborted();
    const entries = buildFulfillmentSecretCodeExportEntries(orders, options);
    const ethereumEntries = entries.filter(entry => entry.orderId.startsWith('111k_devnet:') && entry.boxId);
    const preparationPercent = ethereumEntries.length ? 20 : 0;
    if (ethereumEntries.length) {
      const scopes = new Map(orders.map(order => [fulfillmentOrderKey(order), ethereumPreviewScope(order)]));
      let loaded = 0;
      for (let index = 0; index < ethereumEntries.length; index += 4) {
        const results = await Promise.allSettled(ethereumEntries.slice(index, index + 4).map(async entry => {
          const src = await loadEthereumFulfillmentPreview('crate_receipt', entry.boxId!, scopes.get(entry.orderId), signal);
          entry.previewImages = [{ src }];
          report(++loaded / ethereumEntries.length * preparationPercent);
        }));
        signal.throwIfAborted();
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
      }
    }
    let part = 0;
    let saved = 0;
    const onPart = async (blob: Blob, last: number) => {
      signal.throwIfAborted();
      part++;
      const ready = new Promise<void>(resolve => {
        setProgress({ stage: 'part', count, part, first: saved + 1, last, save: () => resolve() });
      });
      await raceWithSignal(ready, signal);
      signal.throwIfAborted();
      if (!isCurrentScope()) return;
      dependencies.downloadBlobFile(filename.replace(/\.zip$/, `-part-${String(part).padStart(3, '0')}.zip`), blob);
      saved = last;
      if (saved < count) {
        setNotice(`Exported ${saved} of ${count} PNGs.`);
        setProgress({ stage: 'zip', count, percent });
      }
    };
    const zip = await dependencies.buildSecretCodesZipBlob(entries, value => {
      report(preparationPercent + value / 100 * (100 - preparationPercent));
    }, signal, { onPart });
    if (signal.aborted || !isCurrentScope()) return;
    if (part) await onPart(zip, count);
    else dependencies.downloadBlobFile(filename, zip);
  }

  async function download(kind: FulfillmentExportFilenameKind, scope: 'all' | 'loaded') {
    onMenuClose();
    if (scope === 'loaded' && (!displayedOrders.length || (kind === 'secret-codes' && !displayedSecretCodeCount))) return;
    await runExport({ stage: 'reading', count: 0 }, async (signal) => {
      const current = () => !signal.aborted && isCurrentScope();
      const orders = scope === 'loaded' ? displayedOrders : await dependencies.loadAllFulfillmentOrders({
        dropIds: selectedDropIds,
        orderVisibilityFilter,
        isCurrentScope: current,
        signal,
        onProgress: count => { if (current()) setProgress({ stage: 'reading', count }); },
      });
      if (!current()) return;
      if (!orders.length) {
        setNotice('No orders match this filter.');
        return;
      }
      const filename = buildFulfillmentExportFilename({ kind, selectedDropId, orderVisibilityFilter, scope });
      const selection = scope === 'loaded' ? 'loaded' : 'matching';
      const summary = `${orders.length} ${selection} ${orders.length === 1 ? 'order' : 'orders'}`;
      if (kind === 'secret-codes') {
        const count = countFulfillmentSecretCodeExportEntries(orders);
        if (!count) {
          setNotice(`No available secret codes in ${summary}.`);
          return;
        }
        const targets = scope === 'loaded' ? fulfillmentFigureMetadataTargets : codeTargets(orders);
        await downloadZip(orders, targets, count, filename, signal);
        if (!current()) return;
        setNotice(`Exported ${count} ${count === 1 ? 'PNG' : 'PNGs'} from ${summary}.`);
      } else {
        const payload = kind === 'orders'
          ? buildFulfillmentOrdersExport(orders, { dropById, figureMetadataByKey })
          : buildFulfillmentAddressExport(orders);
        dependencies.downloadJsonFile(filename, payload);
        setNotice(`Exported ${summary}.`);
      }
    });
  }

  return {
    displayedSecretCodeCount,
    busy: statusPending || progress !== null,
    progress,
    error,
    notice,
    cancelExport,
    download,
    downloadSecretCodePng,
  };
}
