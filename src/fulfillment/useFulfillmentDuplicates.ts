import { useLayoutEffect, useReducer, useState } from 'react';
import { LITTLE_SWAG_BOXES_DROP_ID, type FulfillmentDuplicateFigure } from '../../shared/fulfillmentDuplicates';
import { listFulfillmentDuplicateFigures } from '../api/fulfillment';

const empty: FulfillmentDuplicateFigure[] = [];

export function useFulfillmentDuplicates({ enabled, saving, isCurrentScope }: {
  enabled: boolean;
  saving: boolean;
  isCurrentScope: () => boolean;
}) {
  const [revision, refresh] = useReducer((value: number) => value + 1, 0);
  const [figures, setFigures] = useState<FulfillmentDuplicateFigure[] | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');

  useLayoutEffect(() => {
    setFigures(null);
  }, [enabled, isCurrentScope]);

  useLayoutEffect(() => {
    setStatus('loading');
    if (!enabled || saving || !isCurrentScope()) return;
    const controller = new AbortController();
    const { signal } = controller;
    void listFulfillmentDuplicateFigures({ dropId: LITTLE_SWAG_BOXES_DROP_ID }, signal).then(
      result => {
        if (signal.aborted || !isCurrentScope()) return;
        setFigures(result.figures);
        setStatus('ready');
      },
      () => { if (!signal.aborted && isCurrentScope()) setStatus('failed'); },
    );
    return () => controller.abort();
  }, [enabled, saving, isCurrentScope, revision]);

  return {
    figures: figures ?? empty,
    loading: enabled && status === 'loading' && figures === null,
    refreshing: enabled && status === 'loading' && figures !== null,
    failed: enabled && status === 'failed',
    refresh,
  };
}
