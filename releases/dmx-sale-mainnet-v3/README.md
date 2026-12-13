# DMX mainnet V3 · 13 December 2026

[DMXSaleControllerV3](https://etherscan.io/address/0xce3f7240ec73216826b805dc3982e1fe8ce594f0#code)
owns the [original DMX collection](https://etherscan.io/address/0xe7801065a91aa8e472dffe893dfb29d2c3d4798a#code).
All four transactions finalized. The [storefront](https://mons.shop/divination_machina_x)
reopened at 0.13 ETH per card and USD 199 plus applicable tax for Stripe.

The [V2 nomination](https://etherscan.io/tx/0xc3916bc7bcb2ec3e01776731c1e963f6df1b70ed0d445f1868dfda7da787f281)
closed ETH purchases at block 26,622,889. The
[V3 handoff](https://etherscan.io/tx/0xae26a8d2abdd45106d8a8a9dc0b5e87221b1dd4fe621705436a3a444527d3c10)
imported the free cards, accepted ownership and opened at block 26,622,894.
The on-chain purchase pause lasted 60 seconds. Stripe checkout creation
paused separately for approximately 8 minutes 36 seconds during settlement
checks, API publication and handoff. Collection minting and redemption
stayed enabled throughout.

The original 499 sale cards reconciled to 32 V2 native purchases, six
unclaimed paid allocations across five completed orders and 461 free V3
cards. All six V2 activations still matched their original credentials.
V2 retained its 32 paired NFC receipts and 0.65 ETH in proceeds. No claim,
redemption, customer purchase or fulfillment transaction was needed on
mainnet for acceptance. A local fork of the finalized deployment exercised
redemption and checked the original receipt owners and discount counts.

The [allocator transfer](https://etherscan.io/tx/0x723195b83984e62d6d3769ce0a323860cae930b5dd41b5d3796d5bc3e1fa0d50)
provided 0.01313525990067305 ETH of administrator funding. Total transaction
fees including funding were 0.009779937310990194 ETH against a 0.015 ETH
ceiling. The administrator retained 0.005249541291190806 ETH.

**Discounts started paused.** Revision 1 has eight empty slots, one shared
discounted card per wallet and a total cap of zero. Follow the
[tier editor instructions](../../scripts/dmx-sale/V3.md#edit-discounts)
to set allowlists, prices and caps before enabling the discount.

## Verification

- [Finalized deployment and inventory](deployment.json)
- [Source verification](source-verification.json)
- [Checkout reconciliation and desktop/mobile checks](application.json)
- [Scheduled reconciliation](scheduler-observation.json)
- [Local redemption rehearsal](redemption-rehearsal.json)
