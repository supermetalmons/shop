# Shop features

[`App.tsx`](../App.tsx) mounts the shop once. Its hooks run in order across product changes, claims and WIP previews.

1. [`useShopSession`](useShopSession.ts) restores checkout and account state, resolves the inventory owner and keeps wallet and transaction recovery active.
2. [`useShopInventory`](useShopInventory.ts) builds the displayed inventory and selection from the current reveal snapshot.
3. [`useShopCommerce`](useShopCommerce.ts) connects purchase, delivery, claim and receipt actions to sign-in and recovery. It resets dialogs when the wallet or owner changes.
4. [`useShopHeader`](useShopHeader.ts) coordinates the wallet menu with product actions. [`ShopProductPage`](ui/ShopProductPage.tsx) switches the visible route and shares the same inventory controls across products.

[`interaction.ts`](interaction.ts) defines which actions and dialogs block each other. Keep logout and route reload conditions separate. A queued DMX checkout blocks logout while the page can still recover a failed runtime download.

[`products.ts`](products.ts) builds the storefront from Solana deployments, announcement metadata and Ethereum products. Each product supplies the route, network visibility and catalog presentation. The Ethereum page selects its lazy loader and chain independently of the background Solana wallet. Keep the registry lightweight so the catalog can render before wallet startup. The HTML preload and pending panel both use `publicMintPreview`.

`ShopLayout` owns the fixed header, catalog and scroll restoration. Production builds render the header and home catalog into the HTML template in `scripts/shared/storefrontStartup.ts`. React hydrates them in place. Each catalog click saves the scroll position on the new product history entry, including clicks before hydration.

`RoutedShop` loads wallet and commerce code alongside guest validation. Public drops preload their image and show the mint panel in an inert wrapper. `ShopLayout` cancels touches that began on the preview before they can activate the live controls. Changing the product, selection, quantity or price during a pointer or Space press requires a fresh press.

The preorder generator compacts consecutive card IDs into ranges. Vite stores differences between successive common card IDs in production builds. Both preserve the original IDs and order. Shop and DMX shipment dialogs load `DeliveryForm` on first open and support retrying a failed download. The standalone checkout imports it directly. The production build test reserves at least 10 KiB of the shop's 470,000-byte gzipped JavaScript budget.

`NfcPage` keeps the artwork mounted while claim links load `TarotClaimRuntime` and validate the scan. Artwork-only links skip that download. When the active scan exists only in memory, a failed module download retries once in place and automatic reloads stay blocked.

Stripe returns keep navigation unavailable until the matching checkout handler reads the URL. Cleaning up a cancellation URL preserves a fresh Mint or Checkout click made on that page while DMX loads. Navigating to a different return cancels the pending action even if cleanup produces the same product URL. Run `npm run test:shop:history` to check startup, panel appearance, scroll restoration and checkout returns in Chromium.

[`stripeCheckoutState.ts`](purchase/stripeCheckoutState.ts) defines the transitions through preparation, session creation, waiting, redirect and retry. Every launch gets a unique attempt even when it reuses a Stripe operation ID. [`stripeCheckout.ts`](purchase/stripeCheckout.ts) runs the requests, timers and navigation watchers. `useStripeCheckoutLaunch` exposes the current controls to React. Navigating to a different product or query ends the attempt and releases the controls immediately. A session that arrives later is saved for order recovery without redirecting or changing a newer checkout.

[`dmxSaleIntent.ts`](../ethereum/dmxSaleIntent.ts) tracks a single queued Mint or Checkout click while DMX loads. Changing the bound wallet address or provider requires a fresh Mint click. DMX discards queued clicks when the product or query changes or the browser starts leaving the document. Mint cancellation covers runtime loading, wallet connection, price checks and gas estimation. Once DMX sends the transaction request to the wallet, it keeps the purchase record and processes the wallet reply even after navigation. Solana logout and DMX checkout block each other from the time the buyer starts either action.

Overlapping checkout requests in the same tab can finish in either order. The newest checkout waits for the other session requests to settle before navigating, so stopping navigation cannot cancel an earlier session request. Stopping the wait leaves those requests running. Both flows recheck the buyer before redirecting, and DMX also checks the quote.

Stopping a redirect on the same page keeps the operation ID and original return URL for a retry by the same buyer with the same order. Editing the fragment leaves checkout pending. With the Navigation API, Back or Forward across a fragment unlocks checkout when it interrupts the redirect. Without that API, a fragment edit and a history traversal can look identical, so checkout stays locked. After ten seconds, “Stop waiting” lets the buyer interrupt the redirect manually, even if inventory sells out. The timer alone never starts a retry or unlocks checkout.

The browser can stop unrelated downloads while canceling a redirect. Each interruption allows one retry of affected routes, showcase modules, reveal scenes and WIP viewers. Because browser Stop can go undetected, a failed module also gets one retry per active redirect if no interruption was reported. Further failures follow normal error recovery. Checkout tracks pending images from the start of the redirect so “Stop waiting” can also restore previews interrupted earlier by the browser.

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
