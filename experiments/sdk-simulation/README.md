# Offline SDK simulation

Run from this directory with Node 22 or later. Only this experiment needs
the pinned OpenAI SDK. Installation may download the package. Use
`npm ci --offline --ignore-scripts` when the package is already cached.

```sh
npm ci --ignore-scripts
npm test
npm run simulate
```

The dedicated test command runs `sdk-check.mjs`. The root experiment suite
can run without installing this optional package.

The SDK serializes Responses API calls and parses in-memory HTTP responses.
A random disposable string satisfies the client constructor. No API key,
account, endpoint configuration, Slack setup or live access is needed.
The transport accepts only the simulated route. Tests block global fetch
and socket connections and exercise throttling, cancellation and bad output.

The 24-call screen is the prefix of the 144-call schedule. Each response
echoes an isolation key to test request matching. Two scripted models also
exercise the G4 handoff and G5 verification comparisons with synthetic
records. Reviewer times, revision and model IDs are placeholders. Measured
latency reflects local processing.

These receipts establish protocol behavior only. They cannot measure model
quality, count toward real evidence, authorize a paid trial or promote a
profile. The live budget checks remain unchanged.
