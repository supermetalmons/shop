import { mutateDeliveryOrder, type ShipStationOrder } from '../src/fulfillmentStorePersistence.js';
import { transitionShipStation, type CommandInput, type CommandResult } from '../src/shipstation/orderTransitions.js';
import type { TransitionContext } from '../src/shipstation/transitionTypes.js';

function commandTypes(
  ctx: TransitionContext,
  order: ShipStationOrder,
  command: 'purchase-unknown' | 'purchase-failed',
  uncertain: CommandInput<'purchase-unknown'>,
  failed: CommandInput<'purchase-failed'>,
) {
  // @ts-expect-error A possible failure requires the quote evidence and clock.
  void transitionShipStation(ctx, command, uncertain);
  // @ts-expect-error The transaction must enforce the same pairing.
  void mutateDeliveryOrder(order, command, uncertain);

  const { acceptedLabel, ...attempt } = uncertain;
  // @ts-expect-error Misspelling the optional label would lose the purchase evidence.
  void transitionShipStation(ctx, 'purchase-unknown', { ...attempt, acceptedLable: acceptedLabel });
  // @ts-expect-error The transaction must reject the same typo.
  void mutateDeliveryOrder(order, 'purchase-unknown', { ...attempt, acceptedLable: acceptedLabel });
  void transitionShipStation(ctx, 'purchase-unknown', { ...attempt, acceptedLabel });
  void mutateDeliveryOrder(order, 'purchase-unknown', { ...attempt, acceptedLabel });

  const request = command === 'purchase-failed' ? [command, failed] as const : [command, uncertain] as const;
  type Result = CommandResult<typeof command>;
  void (transitionShipStation(ctx, ...request).value satisfies Result);
  void (mutateDeliveryOrder(order, ...request) satisfies Promise<Result>);
}

void commandTypes;
