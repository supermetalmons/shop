import * as nft from '../../shared/ethereum/nft111k.generated.ts';
import type { EthereumDeliveryQuote, Hex } from '../../shared/ethereum/protocol.ts';

declare const quote: EthereumDeliveryQuote;
declare const ids: readonly string[];
const data = nft.redeemForDelivery.encode(ids, quote, '0x') satisfies Hex;
const decoded = nft.redeemForDelivery.decodeInput(data);
if (decoded) {
  decoded[1].fee satisfies bigint;
  decoded[1].receiptIdsHash satisfies Hex;
  nft.redeemForDelivery.encode(...decoded);
}
nft.getTokenInfos.decodeResult(data) satisfies [[bigint, bigint, string][]];

// @ts-expect-error The contract requires a delivery configuration.
nft.redeemForDelivery.encode(ids, { ...quote, configId: undefined }, '0x');
// @ts-expect-error Only the three-argument transfer overload is bound.
nft.safeTransferFrom.encode(quote.wallet, quote.wallet, 1, '0x');
// @ts-expect-error Batch opening requires an array.
nft.unboxCrates.encode(1);
// @ts-expect-error A discounted purchase requires a proof.
nft.mintCratesDiscounted.encode(2);
