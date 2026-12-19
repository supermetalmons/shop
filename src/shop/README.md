# Shop features

`App.tsx` composes the shop and coordinates modal priority and shared wallet/owner resets.

`useAppRoute` resolves browser navigation once. `RoutedShop` starts loading `ShopLayout` and `ShopRoute` in parallel. The layout owns the fixed header, scroll restoration and catalog. Keep tile previews in the route and media configuration so the catalog can load without reveal code. `App` adds the account controls to the fixed header and mounts inventory and recovery when `ShopRoute` loads. Each product frame keeps its own header spacer.

Ordinary visits can open a product while the shop loads. On a Stripe return, the layout waits for the matching checkout handler to read the URL before enabling navigation. Reload keeps the return intact until that point. `useStripeCheckoutPath` also detects returns restored with Back or Forward on the same path. Run `npm run test:shop:history` to exercise these paths in Chromium.

DMX keeps one order cache per network, buyer and session list. A successful return cancels older reads and starts a fresh lookup. Confirmed deliveries remain available while provisional cards wait for that lookup. Guest validation can finish after navigation, so marker updates notify the currently mounted page in the same tab.

Shop hooks consume the resolved drop and upcoming fields. Use `shopPath` for shop presentation and lifecycle resets. Claim links and suspended WIP backgrounds display Home while retaining their original URLs. Keep the shop and wallet provider mounted across shop routes so recovery continues.

- `account`: sign-in, profile viewing, and shipment recovery/readiness.
- `purchase`: mint queries, discounts, Solana/Stripe purchase actions, and existing Mi Note preorder recovery.
- `inventory`: server queries, optimistic records, persistence, metadata, and selection.
- `reveal`: frozen snapshots, request/session guards, assets, animations, and viewers.
- `commerce`: delivery/claim coordination and receipt transfer/redemption.
- `ui`: page sections, modal shells, header actions, and feedback.

Compose purchase queries before Stripe recovery, then resolve the account owner before subscribing to inventory. Keep each query single-instance. Subscribe to the shared figure metadata snapshot once per app root. Inventory, shipment, reveal, and fulfillment targets retain their metadata requests while needed; the shared service owns request deduplication and the single retry timer. Release targets on cleanup, and preserve the public metadata cache across wallet changes.

Keep `useShopPreorderRecovery` mounted across shop routes so both mainnet and devnet orders can recover for the connected or authenticated owner. Status suspension gates failure notifications without blocking recovery or inventory rollback.

Inventory source state precedes reveal; inventory presentation consumes reveal's frozen views afterward. Viewer commands take explicit items. Mint actions capture the displayed inventory snapshot, while receipt ownership checks and claim recovery use raw inventory.

Delivery and numeric claims share the prepared-transaction ledger. Receipt transfers and admin redemption share a separate receipt-operation ledger. Preserve wallet generations, persistence keys, and pending-submission recovery when changing those boundaries.

Full Ethereum drops adapt their items into the shared inventory, selection bar, reveal shell, and fullscreen media viewer. Their operation records are local hints scoped to owner and deployment; each expires thirty minutes after submission and only a wallet request or its consumed items are locked. Confirmation and reveal reconciliation update inventory independently of the ephemeral presentation session. Restored records must never open an overlay. Checkout reservations, status requests, and request locks do not participate in full-drop minting or unpacking. Keep the direct-payment relic pages and Solana history separate from this composition.

The 111k inventory shows its first visible page while the remaining pages load. Previews grow when the visible count doubles to limit grid rebuilds. They support selection and viewing. Selection survives automatic retries within the same wallet and deployment. Only the complete query result feeds reveal tracking, transaction reconciliation and opening containers. If the initial load fails, the inventory offers a retry. Refreshes keep the previous complete inventory on screen until the new scan succeeds.

Ethereum redemption entry, claim validation, transaction replacement, and legacy inventory-recovery helpers remain covered by tests for checkout compatibility, although the full drop no longer exposes their UI. Their dormant production exports are recorded in the existing export baseline.
