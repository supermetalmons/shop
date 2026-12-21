# Shop features

`App.tsx` composes the shop and coordinates modal priority and shared wallet/owner resets.

`ShopLayout` owns the fixed header, catalog and scroll restoration. Production builds render the header and home catalog into the HTML template in `scripts/shared/storefrontStartup.ts`. React hydrates them in place. Each catalog click saves the scroll position on the new product history entry, including clicks before hydration.

`RoutedShop` loads wallet and commerce code alongside guest validation. Public drops preload their image and show the mint panel in an inert wrapper. `ShopLayout` cancels touches that began on the preview before they can activate the live controls. Changing the product, selection, quantity or price during a pointer or Space press requires a fresh press.

`NfcPage` keeps the artwork mounted while claim links load `TarotClaimRuntime` and validate the scan. Artwork-only links skip that download. When the active scan exists only in memory, a failed module download retries once in place and automatic reloads stay blocked.

Stripe returns keep navigation unavailable until the matching checkout handler reads the URL. Run `npm run test:shop:history` to check startup, panel appearance, scroll restoration and checkout returns in Chromium.

DMX keeps one order cache per network, buyer and session list. A successful return cancels older reads and starts a fresh lookup. Confirmed deliveries remain available while provisional cards wait for that lookup. Guest validation can finish after navigation, so marker updates notify the currently mounted page in the same tab.

Shop hooks consume the resolved drop and upcoming fields. Use `shopPath` for shop presentation and lifecycle resets. Claim links and suspended WIP backgrounds display Home while retaining their original URLs. Keep the shop and wallet provider mounted across shop routes so recovery continues.

- `account`: sign-in, profile viewing, and shipment recovery/readiness.
- `purchase`: mint queries, discounts, Solana/Stripe purchase actions, and existing Mi Note preorder recovery.
- `inventory`: server queries, optimistic records, persistence, metadata, and selection.
- `reveal`: frozen snapshots, request/session guards, assets, animations, and viewers.
- `commerce`: delivery/claim coordination and receipt transfer/redemption.
- `ui`: page sections, modal shells, header actions, and feedback.

Compose purchase queries before Stripe recovery, then resolve the account owner before subscribing to inventory. Keep each query single-instance. Subscribe to the shared figure metadata snapshot once per app root. Inventory, shipment, reveal, and fulfillment targets retain their metadata requests while needed; the shared service owns request deduplication and the single retry timer. Release targets on cleanup, and preserve the public metadata cache across wallet changes.

Keep `useShopPreorderRecovery` mounted across shop routes so both mainnet and devnet orders can recover for the connected or authenticated owner. Each update groups newly failed and expired orders by wallet, removes their assets from both inventory caches and refreshes once per wallet. Status suspension gates failure notifications without blocking recovery or inventory rollback.

Visible Solana wallets refresh idle inventory and pending boxes every five minutes and immediately on focus. Actions, invalidations and changes to completed results restore the 45-second inventory or 20-second pending-box cadence for two minutes. Each wallet and query type retains its own deadline across mainnet and devnet routes. The two routes keep separate inventory caches. Preorder rollback restarts fast inventory polling even after a failed read. Unresolved mint hints, pending boxes and failed reads keep their respective fast cadence. Mint, reveal and preorder recovery also retain their three-second checks.

Reconnecting a restored owner immediately retries outstanding mint hints. A confirmed mainnet mint waits for fresh, validated mainnet inventory while the same request continues loading optional devnet preorders. If Stripe recovery or preorder rollback replaces that request, the mint waits for the replacement's mainnet preview. Explicit devnet requests and legacy JSON responses wait for the complete inventory.

Stripe recovery cancels earlier reads and shares requests started when the wallet mounts. Recovery ends when the wallet's active inventory fetch succeeds, including a validated mainnet result with incomplete optional devnet data. Cache writes, previews and cancellations leave recovery pending. A failed read retries after five seconds unless a new read starts first. Each recovery starts two minutes of fast polling for inventory and pending boxes.

Inventory source state precedes reveal; inventory presentation consumes reveal's frozen views afterward. Viewer commands take explicit items. Mint actions capture the displayed inventory snapshot, while receipt ownership checks and claim recovery use raw inventory.

Delivery and numeric claims share the prepared-transaction ledger. Receipt transfers and admin redemption share a separate receipt-operation ledger. Preserve wallet generations, persistence keys, and pending-submission recovery when changing those boundaries.

Full Ethereum drops adapt their items into the shared inventory, selection bar, reveal shell, and fullscreen media viewer. Their operation records are local hints scoped to owner and deployment; each expires thirty minutes after submission and only a wallet request or its consumed items are locked. Confirmation and reveal reconciliation update inventory independently of the ephemeral presentation session. Restored records must never open an overlay. Checkout reservations, status requests, and request locks do not participate in full-drop minting or unpacking. Keep the direct-payment relic pages and Solana history separate from this composition.

The 111k inventory shows its first visible page while the remaining pages load. Previews grow when the visible count doubles to limit grid rebuilds. They support selection and viewing. Selection survives automatic retries within the same wallet and deployment. Only the complete query result feeds reveal tracking, transaction reconciliation and opening containers. If the initial load fails, the inventory offers a retry. Refreshes keep the previous complete inventory on screen until the new scan succeeds.

Ethereum redemption entry, claim validation, transaction replacement, and legacy inventory-recovery helpers remain covered by tests for checkout compatibility, although the full drop no longer exposes their UI. Their dormant production exports are recorded in the existing export baseline.
