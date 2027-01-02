# Shop features

[`App.tsx`](../App.tsx) mounts the shop once. Its hooks run in order across product changes, claims and WIP previews.

1. [`useShopSession`](useShopSession.ts) restores checkout and account state, resolves the inventory owner and keeps wallet and transaction recovery active.
2. [`useShopInventory`](useShopInventory.ts) builds the displayed inventory and selection from the current reveal snapshot.
3. [`useShopCommerce`](useShopCommerce.ts) connects purchase, delivery, claim and receipt actions to sign-in and recovery. It resets dialogs when the wallet or owner changes.
4. [`useShopHeader`](useShopHeader.ts) coordinates the wallet menu with product actions. [`ShopProductPage`](ui/ShopProductPage.tsx) switches the visible route and shares the same inventory controls across products.

[`interaction.ts`](interaction.ts) defines which actions and dialogs block each other. Keep logout and route reload conditions separate. A queued DMX checkout blocks logout while the page can still recover a failed runtime download.

[`useSolanaAuth`](../hooks/useSolanaAuth.ts) connects the wallet adapter to a [session controller](../lib/solanaAuthController.ts) and subscribes to its snapshots. The [browser runtime](../lib/solanaAuthRuntime.ts) supplies profile requests, session notifications, the sign-in domain and timers. Each mounted shop or fulfillment page owns its controller. Attaching starts profile polling. Detaching cancels pending actions and prevents late responses from restoring the previous owner.

Within one controller, concurrent sign-in calls for the same wallet share a single pending request. Across controllers on the same page, the [sign-in flow](../lib/solanaWalletSignIn.ts) serializes guest authentication exchanges for the same subject. Staff challenge exchanges can run concurrently.

Each sign-in callback stays bound to its wallet address. Guest and staff sign-in check the current signer immediately before prompting. A wallet change requires a fresh callback.

Sign-in waits for the first [profile read](../lib/profileRefresh.ts). Background reconciliation for a new owner starts after that read settles, even on a temporary failure. The controller reserves its place in the delivery schedule before publishing the signed-in wallet, so reconciliation and its retries preserve newer delivery updates. Queued refreshes can finish after sign-in. Connecting the same wallet restarts reconciliation and preserves delivery updates for that owner. Replacing the owner invalidates outstanding updates. The [controller tests](../../tests/features/account/solanaAuthController.test.ts) run without React or a browser.

Focus, visibility and online events that arrive during a profile refresh share one retry decision. They can queue a follow-up read. Only the latest refresh can set the next polling timer.

[`useEthereumWallet`](../ethereum/useEthereumWallet.ts) owns provider discovery, account selection and restoration. All products share the original `mons.shop.mi-note.ethereum-wallet` preference. Products select their supported chain IDs and use [shared network settings](../../shared/ethereum/network.ts) for wallet prompts and explorer links. The [wallet operation](../ethereum/wallet.ts) checks the account and network before sending.

Ethereum sends return a result scoped to one wallet request. Save the product's reservation in `beforeSend`. The wallet checks the account again after this step. Only the wallet operation classifies errors from `eth_sendTransaction`.

For provider codes `-32000` and `-32003`, only a complete, recognized rejection message releases a local reservation. A message about a returned receipt or a failed replacement leaves the original submission unresolved.

| Result | Recovery |
| --- | --- |
| `not-sent` | Preparation stopped before dispatch. Release any reservation made by this request. |
| `cancelled` | The wallet returned `4001` as a number or string. Allow a fresh approval after releasing the attempt. |
| `rejected` | The provider refused the transaction. DMX, 111K minting and Tarot can retry. [Shipping checkout](../checkout/useEthereumCheckout.ts) keeps its server reservation pending until reconciliation. |
| `unknown` | The wallet reply was lost, ambiguous or missing a valid hash. Keep existing recovery records. Never resend automatically. |
| `submitted` | Record the hash against the original request, even if reporting it fails. Wait for confirmation. |

[`products.ts`](products.ts) builds the storefront from Solana deployments, announcement metadata and Ethereum products. Each product supplies the route, network visibility and catalog presentation. The Ethereum page selects its lazy loader and chain independently of the background Solana wallet. Keep the registry lightweight so the catalog can render before wallet startup. The HTML preload and pending panel both use `publicMintPreview`.

[`dropPolicy`](../config/dropsExtraContent.ts) resolves a deployment ID, deployment or announcement to its family’s media, selection, inventory ordering, reveal and fulfillment settings. Keep this table data-only. [`mintPanelPreview`](../config/dropsExtraContent.ts) serves the pending panel directly, before reveal code loads. [`resolveDropContent`](../lib/dropContent.ts) supplies presentation defaults and attaches frame sequences. [`isMiNoteCardId`](../lib/miNoteCards.ts) defines the shared catalog boundary for direct images and reveal cards.

`ShopLayout` owns the fixed header, catalog and scroll restoration. Production builds render the header and home catalog into the HTML template in `scripts/shared/storefrontStartup.ts`. React hydrates them in place. Each catalog click saves the scroll position on the new product history entry, including clicks before hydration.

The production HTML prioritizes the entry script and the current drop’s preview image and mint panel. NFC links preload the card page instead. As soon as React mounts, the shop, wallet, guest validation and any Ethereum product runtime start in parallel. The preview stays inert until the live controls are ready. `ShopLayout` cancels touches that began on the preview before they can activate the live controls. Changing the product, selection, quantity or price during a pointer or Space press requires a fresh press.

Vite stores differences between successive common card IDs in production builds, preserving the original IDs and order. The production build test reserves at least 20 KiB of the shop's 470,000-byte gzipped JavaScript budget and checks that minting, wallet controls and reveal overlays stay available at startup.

[`ShopForms`](../components/ShopForms.tsx) starts loading the claim, transfer or shipping form when its button receives focus or a pointer enters it. Opening the dialog shares that download and offers a retry on failure. A direct `/claim` visit starts loading the form alongside the shop. The standalone checkout imports `DeliveryForm` directly.

A direct NFC artwork visit loads [the card](ui/ShopNfcPage.tsx) without starting the shop or a guest session. Returning to artwork while the shop downloads also shows the card immediately. Saved scans and Stripe returns still start the shop. Once mounted, the shop stays mounted across NFC navigation so wallet and checkout recovery continue.

[`deferredModule`](../hooks/deferredModule.ts) shares pending downloads and caches successful imports. Each NFC visit uses the same link and claim request objects for preloading and rendering. If a preload fails before the shop mounts, the page shows that failure immediately. **Retry** and new visits start fresh attempts. For a memory-only scan, each module gets one automatic JavaScript retry. The browser may also request the card module through the HTML preload.

One **Retry** on a failed shop or card download also retries failed preloads for the current NFC link. A pending download continues and gets a fresh attempt only if it fails. Returning to the card while that retry is queued shares its result. Successful downloads stay cached. Retrying downloads never submits a claim.

`NfcPage` keeps the artwork mounted during claim retries and validation. When the claim controls fail to load, the card shrinks to leave room for the error and **Retry**. The browser tests check both controls against the viewport with a full-size card and verify that the connected wallet keeps its account listener across Back and Forward.

Each Tarot scan has one [claim controller](../ethereum/tarotClaimController.ts). It shares in-flight status reads, schedules retries and watches for finality. Wallet, sponsored and passkey submissions keep separate recovery rules. [Controller tests](../../tests/features/tarot/tarotClaimController.test.ts) supply a clock, storage, wallet and API through the [runtime](../ethereum/tarotClaimRuntime.ts) to exercise delayed replies and chain reorganizations without a browser.

If a sponsored submission returns 401 or 403 without ruling out acceptance, the controller keeps the request ID and checks status once after any cooldown. A known transaction also retains its observer through a late rejection. A second denial leaves claim controls unavailable until a successful status check.

Passkey confirmation belongs to the collection shown when the holder started the action. Resuming also requires the original saved request. A collection change invalidates old callbacks immediately, even before React updates the screen. Wallet receipt checks apply only while the deployment and pending transaction still match.

Each NFC link starts with its own loading state and can reuse a successful download. Switching cards clears the previous card’s download error. If a scan is still in memory, a failed download on Home or another card offers **Retry** and preserves the scan for Back. Cached public artwork stays available offline. Ordinary shop failures retain automatic reload recovery.

Stripe returns keep navigation unavailable until the matching checkout handler reads the URL. Cleaning up a cancellation URL preserves a fresh Mint or Checkout click made on that page while DMX loads. Navigating to a different return cancels the pending action even if cleanup produces the same product URL. Run `npm run test:shop:history` to check startup, panel appearance, scroll restoration and checkout returns in Chromium.

For non-DMX orders, [the shop hook](../hooks/useStripeCheckoutRecovery.ts) releases navigation as soon as it reads the return URL. Each mounted shop owns a [Stripe recovery controller](purchase/stripeRecoveryController.ts) that binds the return to a buyer, coordinates guest and wallet checks and publishes a snapshot to React. The [browser runtime](purchase/stripeRecoveryRuntime.ts) supplies the clock, requests, connectivity and first-page cache. [Controller tests](../../tests/features/checkout/stripeRecoveryController.test.ts) drive the same logic without a browser.

A saved `completed` marker lets the original buyer resume recovery after a reload. Without a marker, the shop binds the [return](purchase/stripeReturn.ts) to the first validated buyer. Only shipment presence for that buyer and session can confirm the checkout.

If browser storage is unreadable, the controller keeps checking its in-memory markers and leaves stored entries untouched. If saving a completion fails, the controller retains the original return time and retries the write when it next reads a matching `started` marker for the same buyer, session and drop. This retry still runs when another tab has already removed a different order. The controller respects markers removed or cancelled in another tab.

- **Each successful return starts a fresh check.** A cancellation or malformed return lets the earlier order refresh shipments and inventory silently. The shop queues a warning for malformed returns. After two minutes without confirmation, it asks the buyer to check their email before retrying, even if the original buyer still needs to sign in.
- **Stock estimates expire at the original return deadline.** Only the returning buyer sees the estimate. Signing in late or switching buyers cannot extend it. The [stock refresh](../hooks/useMintProgress.ts) targets the returned drop and supersedes any earlier read for that drop. Updated mint totals can clear the estimate sooner.
- **Stripe feedback waits for a clear view.** The checkmark, screen reader announcement and warnings wait for a visible tab with all shop dialogs, wallet pickers and the vending screen closed. Warnings get a full display interval. Confirmation clears the warning. A new return or cancellation clears earlier feedback. Switching buyers or losing the signed wallet for a wallet order also dismisses queued or visible success.
- **[Guest checks](purchase/stripeGuestRecovery.ts) run only while visible and online.** If a check becomes due while away, it runs on return. At two minutes, empty history gives way to the sign-in prompt. The final check waits for buyer validation and any earlier lookup to finish, even past that deadline.
- **Guest history stays with the buyer.** A connected wallet hides guest history but still allows verification before sign-in. The controller keeps the last successful page for the same buyer through revalidation or a temporary wallet connection, even after the query cache expires. The shop shows shipment preparation only after a match. Visible history refreshes on a match and independently during temporary verification failures. A first history read starting at or after the deadline gets one retry on temporary failure. Refreshing history preserves loaded pages and never repeats confirmation. Switching buyers clears the displayed pages.
- **[Wallet checks](purchase/stripeWalletRecovery.ts) look for each session before reconciling.** Connecting or disconnecting a restored wallet restarts an interrupted merge while preserving any completed delivery check for that attempt. A match starts inventory recovery for that wallet. The mounted controller remembers each buyer's confirmed sessions so failed storage writes cannot restart automatic checks. A fresh return still verifies its own session. After automatic retries end, later profile refreshes can still confirm outstanding sessions. Switching buyers or starting a new attempt cancels stale reads.

[`stripeCheckoutState.ts`](purchase/stripeCheckoutState.ts) defines the transitions through preparation, session creation, waiting, redirect and retry. Every launch gets a unique attempt even when it reuses a Stripe operation ID. [`stripeCheckout.ts`](purchase/stripeCheckout.ts) runs the requests, timers and navigation watchers. `useStripeCheckoutLaunch` exposes the current controls to React. Navigating to a different product or query ends the attempt and releases the controls immediately. A session that arrives later is saved for order recovery without redirecting or changing a newer checkout.

The [DMX sale session](../ethereum/dmxSaleIntent.ts) accepts one action at a time. Both early clicks and clicks after startup enter the same queue. The [lazy runtime](../ethereum/useDmxPurchase.ts) takes the action once and keeps logout blocked until Stripe takes over checkout. Solana logout also blocks DMX checkout.

[Mint preparation](../ethereum/dmxMint.ts) waits for the original wallet, sale and price to match. Changing the bound account or provider requires a fresh click. Leaving the page or changing the product or query cancels the attempt through gas estimation. At wallet dispatch the session stops accepting cancellation. The [purchase journal](../ethereum/dmxPurchaseJournal.ts) keeps the request until the wallet reply is resolved, even after navigation. An ambiguous reply requires the buyer to choose **Check previous mint**.

Overlapping checkout requests in the same tab can finish in either order. The newest checkout waits for the other session requests to settle before navigating, so stopping navigation cannot cancel an earlier session request. Stopping the wait leaves those requests running. Both flows recheck the buyer before redirecting, and DMX also checks the quote.

Stopping a redirect on the same page keeps the operation ID and original return URL for a retry by the same buyer with the same order. Editing the fragment leaves checkout pending. With the Navigation API, Back or Forward across a fragment unlocks checkout when it interrupts the redirect. Without that API, a fragment edit and a history traversal can look identical, so checkout stays locked. After ten seconds, “Stop waiting” lets the buyer interrupt the redirect manually, even if inventory sells out. The timer alone never starts a retry or unlocks checkout.

The browser can stop unrelated downloads while canceling a redirect. Each interruption allows one retry of affected routes, showcase modules, reveal scenes and WIP viewers. Because browser Stop can go undetected, a failed module also gets one retry per active redirect if no interruption was reported. Further failures follow normal error recovery. Checkout tracks pending images from the start of the redirect so “Stop waiting” can also restore previews interrupted earlier by the browser.

DMX keeps one order per network, guest and Stripe session in memory.
[Checkout and history reads](../ethereum/useDmxOrderHistory.ts) use the
[same rules](../ethereum/dmxOrderView.ts) to select the newest assignment.
A newer confirmation wins over an older preview in either response order.
A broken link withdraws the cards. At the same checkout revision, a watched
order needs a checkout lookup started after the latest dispute to restore them.

The vending machine, shipment list and polling share a visibility check.
A returning checkout needs a matching purchased quantity from a saved
marker or checkout lookup. An omitted lookup hides the cards until a
successful lookup supplies that quantity. A preview also requires a fresh
response for the active checkout list.

Each page reports disputes immediately. The shop waits for the last page
before checking for missing shipments. A changed listing can trigger a
fresh verification in batches of up to 20. Buyers can retry unresolved
orders outside the active poll.

[DMX wallet shipments](../ethereum/useDmxRedemptionHistory.ts) share one
paginated query per redemption scope and session expiry. Every 30 seconds
the shop refreshes loaded pages in order, up to 100 shipments per request.
Redemption confirmation waits for pending pagination before refreshing.
Leaving the page clears shipment data and preserves any retry deadline.

[Profile and guest shipments](../hooks/useShipmentHistory.ts) use the
supplied first page for initial display. Multi-page refreshes read from
page one with fresh cursors and keep the previous list visible until ready.

Shop hooks consume the resolved drop and upcoming fields. Use `shopPath` for shop presentation and lifecycle resets. Claim links and suspended WIP backgrounds display Home while retaining their original URLs. Keep the shop and wallet provider mounted across shop routes so recovery continues.

- `account`: sign-in, profile viewing, and shipment recovery/readiness.
- `purchase`: mint queries, discounts, and Solana/Stripe purchase actions.
- `inventory`: server queries, optimistic records, persistence, metadata, and selection.
- `reveal`: frozen snapshots, request/session guards, assets, animations, and viewers.
- `commerce`: delivery/claim coordination and receipt transfer/redemption.
- `ui`: page sections, modal shells, header actions, and feedback.

Compose purchase queries before Stripe recovery, then resolve the account owner before subscribing to inventory. Keep each query single-instance. Subscribe to the shared figure metadata snapshot once per app root. Inventory, shipment, reveal, and fulfillment targets retain their metadata requests while needed; the shared service owns request deduplication and the single retry timer. Release targets on cleanup, and preserve the public metadata cache across wallet changes.

The [inventory query](../lib/inventoryQuery.ts) loads one JSON result for the selected networks. Every Mi Note card uses the same inventory, viewing and shipping paths. Startup discards retired checkout markers and recovery records.

For collections over 64 items, [InventoryGrid](../components/InventoryGrid.tsx) initially renders visible rows with a two-row buffer. **Show all** makes every item available to screen-reader navigation and button lists. **Show fewer items** restores windowing. Each inventory and receipt grid keeps its own choice until it empties or unmounts. Selection and reconciliation always use the complete inventory.

The [grid window](../components/inventoryWindow.tsx) keeps keyboard tab stops, a single selected item and the active reveal source mounted. During a refresh, it preserves the position of a focused tile that remains in the inventory and was visible below the fixed header. Tiles fully covered by the header are excluded. Once the grid reaches the header, the fallback uses the median movement of the remaining visible tiles so a single reordered item cannot pull the page away from its neighbors. Changing `shopPath` discards any pending grid adjustment so [route navigation](../hooks/useHomePageScrollRestoration.ts) controls the scroll position.

The grid reads column widths and the row gap from CSS. Set `certificates.inventoryAspectRatio` to the receipt width divided by its height. Tiles default to square, and skipped rows reserve the height of their tallest tile.

Visible Solana wallets refresh idle inventory and pending boxes every five minutes and immediately on focus. Actions, invalidations and changes to completed results restore the 45-second inventory or 20-second pending-box cadence for two minutes. Each wallet and query type retains its own deadline across mainnet and devnet routes. The two routes keep separate inventory caches. Unresolved mint hints, pending boxes and failed reads keep their respective fast cadence.

The [inventory query](../hooks/useInventory.ts) owns one refresh schedule. Call `watchInventoryChanges()` in an effect and return its cleanup while waiting for local mints or revealed figures. The first watcher requests an immediate refresh. React Query checks every three seconds while the page is visible until the last watcher leaves. An open reveal suspends the local mint and figure checks.

Reconnecting a restored owner immediately retries outstanding mint hints. A confirmed mint waits for the inventory refresh. If Stripe recovery replaces that request, the mint waits for the replacement.

Stripe recovery cancels earlier reads and shares requests started when the wallet mounts. Recovery ends when the wallet's active inventory fetch succeeds. Manual cache writes and cancellations leave recovery pending. A failed read retries after five seconds unless a new read starts first. Each recovery starts two minutes of fast polling for inventory and pending boxes.

The [inventory selection controller](inventory/useInventorySelection.ts) handles selection, pruning, dismissal and previews. Solana keeps its selection in the shop session so a restored owner can sign in without losing it. The 111k and DMX pages own their selections by wallet and deployment. DMX displays selected cards in inventory order and submits their token IDs in ascending numerical order for redemption. The [selection bar](ui/ShopSelectionBar.tsx) renders only the actions each product provides. Automatic clears are silent. Explicit Solana dismissal cancels pending selection actions.

Inventory source state precedes reveal; inventory presentation consumes reveal's frozen views afterward. Viewer commands take explicit items. Mint actions capture the displayed inventory snapshot, while receipt ownership checks and claim recovery use raw inventory.

[`transactions.ts`](reveal/transactions.ts) submits box openings and reconciles uncertain reveal submissions. Check that the opening still belongs to the current wallet and presentation before signing, after signing and before a retry. An early tap on a Clear Card or Mi Note pack waits for opening confirmation and only reveals in the original presentation.

Dismissing a pack releases the preview controls while the opening remains locked until settlement. An admin viewing a different inventory receives the original wallet’s updates and warnings on return. Changing the connected wallet discards its pending work.

Each WebGL viewer uses a [runtime](../lib/webglRuntime.ts) per mount. Pass a host for a new canvas or a canvas owned by React for Clear Cards. The runtime disposes every renderer and releases the contexts of canvases it creates. For Clear Cards, it resets WebGL state before returning the canvas to React. The viewer keeps the context through renderer replacements and releases it when React detaches the canvas, even if the next renderer has yet to initialize.

The runtime cancels pending frames, removes listeners and releases scene resources in reverse registration order. Register loaded models with `onDispose` before checking `signal.aborted` so a late model is released immediately. Each scene controls its camera, lighting, pixel density, clock and pause behavior.

[Solana transaction stages](../lib/solanaTransaction.ts) apply to mints, pack openings, claims, deliveries, receipt transfers and admin redemptions. Wallet and RPC adapters interpret failures at the call that failed. Retry and display code consume the resulting outcome.

Leaving a product or changing wallets cancels mint preparation and retries. Dismissing an inventory selection cancels only its Open or Send action. When the wallet signs separately, the shop checks cancellation again before broadcasting.

Admin redemptions check the wallet, adapter and staff sign-in before each preparation request, including HTTP retries, and before asking the wallet to approve. Refreshing the same credential preserves the approval. Expiry, sign-out or a replacement sign-in stops further preparation and approval, even for the same wallet.

When a wallet signs separately, the shop checks again before broadcasting. For admin pack redemption, a send-only wallet handles approval and broadcast together. Once the shop calls `sendTransaction`, signing out cannot recall the request. Cancel in the wallet if its prompt is still open. The shop records and checks any returned signature even if the staff session has ended.

Recovery warnings and confirmed pack removals follow the connected wallet even when its adapter changes or the admin views another inventory. A timeout keeps the support record and refreshes the original inventory if it is still on screen. Closing or replacing Shipment protects the new selection and dialog.

Mints and pack openings share a warning for unresolved submissions. It includes the signature when available or directs the buyer to check wallet activity. A hidden tab, preview, NFC page, wallet picker or DMX vending reveal pauses the warning. It gets a full display interval when the buyer returns. Switching wallets clears that wallet's warnings. Submission warnings and Stripe checkout errors wait their turn before recovery notices appear.

The shop remembers watched DMX purchases for the current Ethereum wallet session. The vending machine shows verified failures beside Close. A newer receipt that contradicts a provisional failure clears the error immediately, even when another tab holds the journal lock. The machine waits for the saved receipt before revealing cards.

Wallet purchase notices wait until the vending reveal closes and the notification slot is free. A provisional failure needs a fresh receipt check after dismissal. Finalized DMX failures are acknowledged after a full visible interval. Only the latest retry message waits behind payment warnings. Opening a reveal clears retry instructions.

| Stage | Rule |
| --- | --- |
| Preparation and signing | A refusal stops the request without retry or recovery. Claim and receipt transfer forms show the refusal inline. |
| Wallet send or signed broadcast | Only an unambiguous preflight blockhash expiry permits one retry after revalidation. Conflicting errors block retry. A generic rejection message cannot override evidence of submission. |
| Already processed | Check the known signature or expected accounts. If neither confirms the operation, stop and warn without another approval. |
| Submitted | Record the signature before polling. Keep it for recovery on timeout or a recording failure. Only confirmed status or verified account changes can establish success. |

After signed broadcast, keep the local payer signature for recovery unless the failure is definitive. A send-only wallet must supply one unambiguous structured signature for polling. If it signs the transaction in place, that signature must agree with any signature in its response or error. In-place signing alone cannot establish submission or prevent a retry after a definitive preflight expiry. A conflicting RPC code or simulation error prevents an expiry retry. Nested text can reveal conflicting expiry evidence even when browser serialization removes the SDK fields. Text alone never supplies a signature to poll. Unresolved or conflicting results never start another approval.

### Reveal renderers

For a drop that uses an existing renderer, set `reveal.renderer` in its [family policy](../config/dropsExtraContent.ts). The [registry](reveal/renderers/registry.ts) resolves the renderer from the item being opened. A viewer can override the drop choice. For example, Mi Note uses a 3D pack and the shared interactive card viewer.

For a new renderer, implement [`RevealRenderer`](reveal/renderers/types.ts), register it by policy key and bind its React component in [`rendererViews`](reveal/renderers/views.tsx). Keep browser initialization in [`useRevealAssets`](reveal/useRevealAssets.ts) so inventory tools can resolve viewers without a DOM. Overlay components load with the shop. Heavy 3D viewers load on demand.

The renderer controls preload timing, geometry, playback, result presentation and dismissal. Keep the full list of revealed IDs for inventory even when the renderer shows only one card. Renderers can allow interaction during wallet approval. The session waits for confirmation before sending the reveal request. Viewer-only overlays never receive that request callback.

An open Mi Note pack can learn its identity from inventory or an on-chain lookup while the visible lists stay frozen. A partial stack stays interactive and shows the available cards in their original order. If none of the selected cards can be displayed, the standard frame renderer uses the drop's configured media. The handoff invalidates the outgoing player's callbacks without requesting another reveal. The fallback accepts Escape and outside taps once playback and the dismissal lock have finished.

Poncho Drifella and Card NFT 2 share the [interactive pack player](../interactive-pack/player.ts) with the pack preview. The [timeline](../interactive-pack/timeline.ts) chooses frame pairs and holds. The [canvas](../interactive-pack/canvas.ts) checks both layers before drawing either. Autoplay starts once its first frame can be drawn with the card ready. The [image cache](../interactive-pack/imageCache.ts) keeps fetched URLs across openings and releases decoded images when the player or stack stops using them.

The [stack](../interactive-pack/useCardStack.ts) advances by card index. Its [motion timings](../interactive-pack/motion.ts) drive both CSS variables and fallback timers. Preserve the distinction between the current card and the order in which the cards are drawn during a swipe. [Player tests](../../tests/features/rendering/interactivePackPlayer.test.ts) cover frame timing and [overlay tests](../../tests/features/rendering/ponchoRevealOverlay.test.ts) cover animation events, fallback timers and gestures.

[`revealSession.ts`](reveal/revealSession.ts) owns requests and deferred work for a single mounted shop. [`overlayState.ts`](reveal/overlayState.ts) tracks entrance, active display and closing separately from pack progress. Both inventory snapshots stay frozen until dismissal finishes. [`useRevealSession`](reveal/useRevealSession.ts) handles entrance, dismissal, scroll and source visibility. Callbacks keep the presentation they started with, even when the next overlay shows the same item.

During frame-sequence autoplay, [`RevealFrame`](reveal/DefaultRevealOverlay.tsx) schedules each tick and subscribes to the live frame number. The shop snapshot updates when the outcome appears and playback finishes. Use `getCurrentOverlay()` for the current frame in event handlers.

The [commerce session](commerce/useCommerceSession.ts) tracks the connected address, wallet adapter and signing method. For [prepared transactions](commerce/preparedWallet.ts), Wallet Standard adapters can report different transaction versions for signing and for signing and sending together. The shop checks the active account and the selected feature's v0 support before approval and again before any broadcast it controls. An approval never switches methods mid-request.

Wallet Standard feature changes update the transfer controls even if the wallet stays connected. Losing separate signing disables receipt transfers. A fresh admin pack redemption can still use a supported send-only wallet.

Changing accounts, adapters or signing methods cancels pending approvals, invalidates claim previews, closes the transfer dialog and marks submitted receipt operations for verification. Returning to the original account or method before React renders cannot revive an approval. A refresh that keeps the same adapter, address and signing method preserves the session.

[Commerce dialogs](commerce/useCommerceModals.ts) track which claim or shipment the shopper opened. An action waiting for the first wallet connection keeps that intent. Closing and reopening the dialog or replacing a claim link cancels the old intent. After a successful claim closes the dialog, the receipt preview captures the new state so reopening the form takes priority.

Delivery and numeric claims share the prepared-transaction ledger. Receipt transfers and admin redemption share a separate receipt-operation ledger. Preserve wallet generations, persistence keys, and pending-submission recovery when changing those boundaries.

[Prepared transaction recovery](commerce/usePreparedTransactionRecovery.ts) shares one in-flight signature check per wallet and submission. Switching wallets stops shipment polling and retries. A running check can still settle the original wallet’s ledger. Only the active wallet receives UI updates. Finding a shipment and refreshing the profile ends shipment polling independently of signature confirmation.

Shipment preparation, wallet approval and broadcast require the same sign-in. Replacing the session cancels outstanding preparation and receipt requests, including HTTP retries, even if the same wallet signs in again. A transaction already broadcast remains eligible for reconciliation.

An admin viewing another profile stays signed in to the shipping wallet. Receipt issuance may continue. Delivery recovery waits for the admin to return before applying results, requesting another page or processing queued orders. Successful issuance refreshes the profile and inventory on return even if the shipment presence check fails.

On return, unfinished shipment checks resume with their original five-minute deadline. Completed or expired checks stay stopped. The queue rechecks the signature state before sending an early recovery request, including one that came due while away. Confirmation replaces a queued request with the final recovery request, and failure or expiry cancels it. A wallet change or sign-out discards deferred work.

Full Ethereum drops adapt their items into the shared inventory, selection bar, reveal shell, and fullscreen media viewer. Their operation records are local hints scoped to owner and deployment; each expires thirty minutes after submission and only a wallet request or its consumed items are locked. Confirmation and reveal reconciliation update inventory independently of the ephemeral presentation session. Restored records must never open an overlay. Checkout reservations, status requests, and request locks do not participate in full-drop minting or unpacking. Keep the direct-payment relic pages and Solana history separate from this composition.

[Ethereum recovery](../ethereum/operationReconciliation.ts) checks up to four receipts at a time and pauses new batches while the page is hidden. Verified wallet details use the same [JSON checkpoints and retry queue](../ethereum/recoveryStorage.ts) as submissions. A replacement reported by another tab releases the matching reservation, but a successful receipt takes precedence. Clearing storage alone leaves local reservations intact.

The [111k inventory query](../ethereum/inventoryQuery.ts) checks up to 100 expected token IDs with the first indexed page. It follows the owner cursor and checks remaining IDs with [supplemental requests](../../scripts/docs/111k_public_api.md#inventory-and-metadata), keeping at most two requests in flight. IDs already returned by the index are removed from pending batches. A catalog revision change triggers one fresh scan. A deployment change invalidates the scan.

The 111k inventory shows its first visible page while the remaining pages load. Previews grow when the visible count doubles to limit grid rebuilds. They support selection and viewing. Selection survives automatic retries within the same wallet and deployment. Only the complete query result feeds reveal tracking, transaction reconciliation and opening containers. If the initial load fails, the inventory offers a retry. Refreshes keep the previous complete inventory on screen until the new scan succeeds.

Ethereum redemption entry, claim validation, transaction replacement, and legacy inventory-recovery helpers remain covered by tests for checkout compatibility, although the full drop no longer exposes their UI. Their dormant production exports are recorded in the existing export baseline.
