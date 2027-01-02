import { buyDiscounted, discountState } from '../../shared/ethereum/dmxSale.generated.ts';
import { CardsRedeemed, redeem, TarotClaimed } from '../../shared/ethereum/tarotCards.generated.ts';
import type { DMXRedemptionQuote } from '../../shared/ethereum/dmx.ts';
import type { Hex } from '../../shared/ethereum/protocol.ts';

declare const quote: DMXRedemptionQuote;
declare const ids: readonly number[];
declare const data: Hex;
const input = redeem.decodeInput(redeem.encode(ids, [], quote, data));
if (input) {
  input[2].configId satisfies bigint;
  redeem.encode(...input);
}
const tiers = discountState.decodeResult(data)[6];
tiers.length satisfies 8;
tiers[0] satisfies [Hex, bigint, bigint, boolean, bigint];
CardsRedeemed.decodeData(data) satisfies [bigint, bigint[], bigint[], bigint[], bigint];
TarotClaimed.encodeTopics(null, 7, 1000006);

// @ts-expect-error Redemption needs a configuration ID.
redeem.encode(ids, [], {...quote, configId: undefined}, data);
// @ts-expect-error A discounted buy requires a proof array.
buyDiscounted.encode(1, 2, 3, data);
// @ts-expect-error The receipt ID is indexed.
TarotClaimed.encodeData(1000006);
