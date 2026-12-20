#!/usr/bin/env node
// Spec 023 T023: fake `claude` executable for child-process regression tests.
import { writeFileSync } from "node:fs"

const out = process.env.BTRAIN_RUNNER_PROBE_OUT
if (!out) {
  process.exit(2)
}

writeFileSync(out, JSON.stringify({
  argv: process.argv.slice(2),
  envKeys: Object.keys(process.env).sort(),
}), { mode: 0o600 })

if (!process.argv[1].endsWith("/claude")) process.exit(0)
await new Promise((resolve) => {
  const timer = setTimeout(resolve, 120_000)
  const stop = () => {
    clearTimeout(timer)
    resolve()
  }
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
})
