# One-off Solana transactions with the Worker signer

Import `runWorkerTransaction` from `scripts/ops/worker-transaction/index.ts` in a
TypeScript operation script. Supply its instructions and domain checks; the helper
handles simulation, signing, submission, confirmation, journals, and Worker cleanup.

The operation argument has these fields:

```ts
import type { Connection, SimulatedTransactionResponse, TransactionInstruction } from '@solana/web3.js';

type Operation = {
  id: string;
  cluster: 'devnet' | 'mainnet-beta';
  authority: string;
  instructions: TransactionInstruction[];
  simulationAccounts: string[];
  preflight: (connection: Connection) => Promise<void>;
  validateSimulation: (result: SimulatedTransactionResponse) => void | Promise<void>;
  verify: (connection: Connection, finalizedSlot: number) => Promise<void>;
  maxFeeLamports?: number;
};
```

`preflight` checks the operation's current prerequisites. `validateSimulation`
checks the expected effects on the requested accounts. `verify` checks finalized
state at or after the supplied slot. Keep these checks in the operation script;
the helper does not infer whether a program's effects match the intended change.
Transaction inputs are copied before callbacks run and remain fixed for the attempt.
The ID `locks` is reserved for target locking. Existing operations with that ID
can still resume from their original journal; new operations must use another ID.

For a Metaplex Core collection URI change, `buildCollectionUriUpdate` from
`scripts/ops/worker-transaction/transaction.ts` builds the instruction from
`{ collection, authority, uri }`. Keep collection identity, metadata, and preserved
plugin checks in the operation's callbacks.

Call `runWorkerTransaction(operation, options)`. Options are:

- `write`: defaults to `false`, for read-only preparation and simulation. Set it
  to `true` only for an authorized operation.
- `recoverOnly`: requires `write: true`; cleans up an existing signer and inspects
  its recorded transaction without a new signer upload, signing, broadcasting, or running
  the operation's current-state callbacks. With no journal, it returns `absent`
  without creating an attempt.
- `root`: optional project root.
- `cloudflare`: optional `{ accountId, workerName }`; otherwise read the API
  Worker identity from the selected checkout's `cloud/workers/api/resources.json`.
- `signerBinding`: defaults to `COSIGNER_SECRET`.
- `checkCancelled` is an optional synchronous function that throws to stop work.
  Both runners check before upload preparation, the upload request, signing and
  each broadcast. If a send may have reached the network, both runners still
  check finality and verify any confirmed effects before signer cleanup.

The default fee cap is 10,000 lamports. The Worker key must be the authority,
sole signer, and fee payer. Transactions use a v0 message without lookup tables
or durable nonces. Additional signers are not supported.

Recovery-only calls return `mode: "recovered"`, `cleanupComplete`, and an
`outcome` with status `absent`, `unsigned`, `finalized`, `failed`, `pending`,
`expired`, or `unknown`. Recovery saves its observation in `journal.recovery`
and leaves `journal.finalized` unchanged. Missing or inconsistent history for a
previously finalized transaction returns `unknown` and preserves the finality
evidence. A malformed status response also returns `unknown`.
Cleanup still runs when chain reads fail or the application's state has changed.
Normal execution must recheck its prerequisites before any further submission.

The private key stays in Cloudflare. A temporary authenticated signer contains
the exact unsigned message and accepts only an empty POST to sign it.
It accepts no caller-provided transaction or target. The runner validates the
returned signature and message before recording and broadcasting the transaction.
Only the selected signing secret is inherited by the temporary signer.

Workers without Durable Objects use an undeployed version with a Version URL.
Temporary versions receive no production traffic. Cleanup preserves production
routing and removes the signer version, restoring the previously latest uploaded
version, including staged changes, when Cloudflare requires a newer version before
deletion. A separate production deployment is recorded without invalidating
verified removal of the signer.
The temporary signer uses its own tested runtime settings; restoration retains
the source Worker's original compatibility date and flags.

Workers with existing Durable Objects use an authenticated remote-development
preview because Cloudflare does not issue Version URLs for these Workers. This
creates no Worker version or production deployment. The preview inherits only
the selected secret from the latest configuration; active and latest identities
are checked around upload, and the signature must match the expected authority.
The signer has a fixed two-minute deadline recorded before upload. Recovery
settles a matching saved transaction before waiting for that deadline. A temporary
RPC outage before the deadline returns promptly with the signed transaction and
preview capability preserved, so the same operation can retry without waiting for expiry. Cleanup
verifies the exact expired response and message hash, or Cloudflare's specific
expired-preview response after the deadline, then clears the saved capability.
Unrelated Worker deployments or staged versions do not block verified cleanup;
the receipt records whether production stayed unchanged.
Cloudflare does not expose a session-deletion API: these signers are
recorded as expired and verified inactive, not deleted. An upload with an unknown
outcome remains pending and is never blindly repeated.

Single transactions and batches make up to three attempts on transient RPC
failures during signed readiness, preflight or simulation, or when a broadcast
response is lost. Each retry checks status and block height, repeats readiness
and simulation for missing messages, and reuses the recorded signatures.
Batches retry only unacknowledged sends whose signatures are still absent.
They record verified successes even when another transaction fails or the
operator stops the batch. If all signatures subsequently finalize and pass
verification, a transient retry error such as `AlreadyProcessed` no longer
blocks completion. Cancellation and permanent failures still stop the operation
and trigger signer cleanup.

If a broadcast remains unacknowledged after three attempts, the runner checks
status again before reporting a missing signature as pending. Retry the same
operation promptly on a pending submission. The runner preserves the live
preview for that retry and verifies expiry on completion or explicit cleanup.
Pass `retrySubmissions: false` to `createScriptSolanaConnection` when supplying
a connection so the runner controls every broadcast attempt.

An unsigned batch can archive its journal and start a fresh attempt if the
upload never started or was definitively rejected without creating a preview.
If the preview was created, the runner first verifies expiry and requires
explicit evidence that signing never started. It saves `signingStarted: true`
immediately before requesting signatures. An uncertain upload, a lost signing
response or an older uploaded batch without this marker requires inspection.

New state is saved under `.operations/worker-transactions/<id>/`:
`journal.json` retains recovery evidence and `receipt.json` records success.
Existing `.cache/worker-transactions/<id>/` operations resume at their original
location; duplicate operation directories in both roots are refused. For a retained
`locks` operation, journal files determine its location because both target-lock
directories normally exist; duplicate journals are refused. Inspection
creates no directories. Each operation directory has an `operation.lock`, and
the command acquires target locks under both `.operations/worker-transactions/locks`
and `.cache/worker-transactions/locks` to exclude older commands. After completion,
copy the public receipt to the relevant release folder when the operation needs
lasting project history.

Unresolved cleanup in either root blocks new operation IDs on that same Worker;
resume the original operation to finish cleanup first. A definitively rejected
upload that created no version does not block other operations. Temporary signer
versions cannot serve as restoration sources, and Workers with Durable Object
bindings are supported only when their existing namespaces are fully identified
and no migrations or declarative Durable Object exports are pending. A local
export requires a namespace binding to the source Worker without an environment
or dispatch-namespace override. The helper freezes the active and latest
namespace bindings and historical migration tags,
checks them before upload, and reports production changes during cleanup. The standalone signer contains
no Durable Object classes, bindings, exports, or migrations and is never deployed.
If the source has no Version URL, the helper reads the Worker's enabled preview
settings. Version-based uploads must return the expected Version URL.
A rejected upload is never retried with a migration or production deployment.

Resume an interrupted operation with the same ID and instructions. Preserve its
journal and resolve any uncertain upload or transaction outcome before starting
another attempt. An expired signed transaction requires inspection and journal
resolution; do not blindly create a replacement. If a lock remains, confirm its
owning process has stopped before removing only that lock. Never delete journals
to bypass unresolved work.
