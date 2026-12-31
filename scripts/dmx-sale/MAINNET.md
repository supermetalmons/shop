# DMX mainnet operations

[V3](./V3.md) owns the collection. Use its tier editor for public and
discounted ETH prices, and the [storefront controls](./README.md#publish-the-mainnet-storefront)
for visibility. The isolated browser rehearsal exercises both discounted
ETH purchases and flat Stripe pricing using local fixtures.

## Refill transaction fees

Use the original operator checkout and its private journals. Check the
allocator address with `npm run dmx-sale:mainnet-allocator -- address`.
Keep the allocator keystore, funding record, and nonce history intact.

To add a chosen amount after opening, quote each payer separately and use
the matching funding command with the approved refill ID. Refills follow
the active mainnet controller. V3 quotes use its imported stock and current
ETH price. The opening journal and prior V2 payments keep their original
controller. Obtain a fresh quote after a controller handoff.

```sh
npm run dmx-sale:mainnet-public -- quote-refill --payer allocator --amount-wei <principal>
npm run dmx-sale:mainnet-public -- fund-allocator --quote-id <approved-allocator-refill-id>
npm run dmx-sale:mainnet-public -- quote-refill --payer relayer --amount-wei <principal>
npm run dmx-sale:mainnet-public -- fund-relayer --quote-id <approved-relayer-refill-id>
```

Review the recipient, principal, current fee commitments and administrator
fee cap before approving a refill. Retry the same payer and quote ID until
the exact transfer finalizes. The command checks the current deployment
before signing and broadcasting, then verifies the canonical recipient,
value, fees and nonce even if the payer spent gas in the meantime. Use a
fresh quote for each additional transfer. Resolve any outstanding signed
transfer before proceeding.

## Historical verification

Keep the [V2 release evidence](../../releases/dmx-sale-mainnet-v2/README.md),
the V2 receipt and claim routes, and the original private journals. V2
deployment, opening, price update and launch acceptance are complete.
The current V3 sale uses the same collection.

With an archive RPC, use `npm run dmx-sale:mainnet-source -- sourcify verify`
or `npm run dmx-sale:mainnet-source -- etherscan verify` to check the V2
source against the original deployment. `npm run dmx-sale:mainnet-public -- verify`
checks the V2 opening transaction and reconciles inventory through the
last block before V2 closed. Keep the original opening journal at
`.operations/dmx-sale-mainnet-public-v1/`. For the V2 allocation
snapshot and transfer to V3, follow [handoff verification](./V3.md#mainnet-v2-handoff).
