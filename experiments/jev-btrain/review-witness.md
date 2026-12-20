# Review submission evidence for Spec 021 T008

Use this offline reader inside the source repository when a trusted collector
already has an original [submitted review delivery](https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request_review).
Ordinary repository events can show a newer head. Leave their event-time head
unknown. The reader does not register a webhook, open a port or fetch reviews.

Pass the complete local set of submitted reviews to the inventory on each
run. The trusted host supplies one repository identity and secret separately.

```js
import { reviewInventory } from "./review-witness.mjs"

const { sources, excluded } = reviewInventory({
  repository, repositoryId, secret, deliveries,
})
```

Each entry in `deliveries` contains the original `deliveryId` (UUID),
`body`, `signature` and `capturedAt`. An invalid receipt or repeated
delivery ID rejects the batch. Keep the original receipts in the trusted
collector. This in-memory check cannot detect replay across partial batches.

`sources` contains the earliest verified snapshot for each eligible review.
`excluded` counts receipts by reason. A stale submission that conflicts
with another version excludes both. The inventory writes nothing. Keep
these sources separate from polling snapshots, which can share the same
source ID without proving the event-time head. For one receipt, use
`reviewWitness` to inspect the verified source and its candidate or stale status.

The trusted host supplies the expected GitHub.com owner/name and numeric
repository ID from its configuration. Use a UTC receipt timestamp ending
in Z with seconds or milliseconds. Pass the original body bytes (at most
1 MiB) and the repository webhook secret as Buffers. Supply the original
[X-Hub-Signature-256](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)
header as a string. Keep the secret separate from deliveries. Never pass
secrets on a command line. The signature covers the body. The receiver
must establish receipt time, source and delivery identity separately.
Reject duplicate delivery IDs at the receiver.

Only submitted reviews with text qualify. Stale reviews retain both revisions
for auditing. Pass only candidate sources to labeling. Keep the original
receipt locally, link it to the returned source ID and deduplicate by
repository, surface and event ID. Do not replace existing polling snapshots.
If two receipts for one event disagree, exclude it pending investigation.

A candidate still needs author eligibility checks, deterministic evaluation,
two independent annotations, adjudication, an eventual outcome and a split
that keeps each PR and normalized template together. Follow the
[offline evidence instructions](README.md#check-pr-evidence-before-a-comparison)
and use `requireEventHead: true` when freezing. No fixture counts as real data.
