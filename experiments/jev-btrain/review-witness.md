# Review submission evidence for Spec 021 T008

Use this offline reader inside the source repository when a trusted collector
already has an original [submitted review delivery](https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request_review).
Ordinary repository events can show a newer head. Leave their event-time head
unknown. The reader does not register a webhook, open a port or fetch reviews.

```js
import { reviewWitness } from "./review-witness.mjs"
import { prAnnotationCandidates } from "./pr-readiness.mjs"

const result = reviewWitness({
  repository, repositoryId, capturedAt, body, signature, secret,
})
// Include earlier verified submissions for the repository when detecting conflicts.
const { eligible, excluded } = prAnnotationCandidates([...previousSources, result.source])
```

The trusted host keeps the previously verified sources in `previousSources`.
It supplies the expected GitHub.com owner/name and numeric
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
