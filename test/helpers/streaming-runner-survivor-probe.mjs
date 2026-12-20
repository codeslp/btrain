#!/usr/bin/env node
// Spec 023 T023: descendant ignores SIGTERM and keeps inherited stdout/stderr pipes open.
import { writeFileSync } from "node:fs"

const pidFile = process.env.BTRAIN_RUNNER_PROBE_PID_FILE
if (pidFile) {
  writeFileSync(pidFile, String(process.pid), { mode: 0o600 })
}
process.on("SIGTERM", () => {})
setTimeout(() => process.exit(1), 12000)
