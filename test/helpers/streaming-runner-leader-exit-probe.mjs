#!/usr/bin/env node
// Spec 023 T023: leader exits immediately after spawning a SIGTERM-proof descendant.
import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const survivor = path.join(here, "streaming-runner-survivor-probe.mjs")

const child = spawn(process.execPath, [survivor], {
  stdio: ["ignore", "inherit", "inherit"],
  detached: false,
  env: process.env,
})
child.unref()
const ready = process.env.BTRAIN_RUNNER_PROBE_READY_FILE
if (ready) {
  writeFileSync(ready, "1", { mode: 0o600 })
}
process.exit(0)
