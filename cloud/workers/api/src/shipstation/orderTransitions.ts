import { labelTransitions } from './labelTransitions.js';
import { purchaseTransitions } from './purchaseTransitions.js';
import { rateTransitions } from './rateTransitions.js';
import { shipmentTransitions } from './shipmentTransitions.js';
import type { ShipmentEmailReview } from './shipmentEmail.js';
import { requireShipStationState, type ShipStationExpectation } from './state.js';
import type { OrderTransition, TransitionContext } from './transitionTypes.js';

const handlers = {
  ...shipmentTransitions,
  ...rateTransitions,
  ...purchaseTransitions,
  ...labelTransitions,

  'review-requested'({ record }: TransitionContext, input: {
    expected: ShipStationExpectation; review: ShipmentEmailReview;
  }): OrderTransition {
    requireShipStationState(record.data, input.expected);
    return { value: undefined, email: { kind: 'review-requested', review: input.review } };
  },

  'review-finished'(_ctx: TransitionContext, { id }: { id: string }): OrderTransition {
    return { value: undefined, email: { kind: 'review-finished', id } };
  },
};

export type ShipStationCommand = keyof typeof handlers;
export type CommandInput<K extends ShipStationCommand> = Parameters<typeof handlers[K]>[1];
export type CommandResult<K extends ShipStationCommand> = ReturnType<typeof handlers[K]>['value'];
export type CommandArgs<K extends ShipStationCommand> =
  K extends ShipStationCommand ? [command: K, input: CommandInput<K>] : never;

const transitions: {
  [K in ShipStationCommand]: (ctx: TransitionContext, input: CommandInput<K>) => OrderTransition<CommandResult<K>>;
} = handlers;

export function transitionShipStation<K extends ShipStationCommand>(
  ctx: TransitionContext, ...request: CommandArgs<K>
): OrderTransition<CommandResult<K>>;
export function transitionShipStation<K extends ShipStationCommand>(
  ctx: TransitionContext, command: K, input: CommandInput<K>,
): OrderTransition<CommandResult<K>> {
  return transitions[command](ctx, input);
}
