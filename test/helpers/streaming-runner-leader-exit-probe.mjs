#!/usr/bin/env node
// Spec 023 T023: leader exits immediately after spawning a SIGTERM-proof descendant.
// BTRAIN_RUNNER_PROBE_SURVIVOR_STDIO=ignore detaches the descendant's output, like a
// provider daemon that stays in the group after the leader's pipes close. The leader
// then waits for the descendant's pid file, so the descendant is running when it exits.
import { spawn } from "node:child_process"
import { existsSync, writeFileSync } from "node:fs"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const survivor = path.join(here, "streaming-runner-survivor-probe.mjs")

const detachedOutput = process.env.BTRAIN_RUNNER_PROBE_SURVIVOR_STDIO === "ignore"
const child = spawn(process.execPath, [survivor], {
  stdio: detachedOutput ? "ignore" : ["ignore", "inherit", "inherit"],
  detached: false,
  env: process.env,
})
child.unref()
const pidFile = process.env.BTRAIN_RUNNER_PROBE_PID_FILE
if (detachedOutput && pidFile) {
  const deadline = Date.now() + 5000
  while (!existsSync(pidFile) && Date.now() < deadline) await delay(20)
}
const ready = process.env.BTRAIN_RUNNER_PROBE_READY_FILE
if (ready) {
  writeFileSync(ready, "1", { mode: 0o600 })
}
process.exit(0)
