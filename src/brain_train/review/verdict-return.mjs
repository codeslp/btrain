// A dispatched reviewer is stopped after its verdict, but only once the
// verdict command has returned. The command publishes the lane's new status
// before it releases locks, cleans up and delivers notifications, so a stop
// timed from the status change can cut that work off.
//
// The runner names a file in VERDICT_DONE_FILE_ENV. A successful verdict
// command creates it when its process exits. If the file never appears (a
// shell that drops the variable, a command that threw after publishing), the
// stop waits at most VERDICT_RETURN_GRACE_MS after the status change.

import { writeFileSync } from "node:fs"

export const VERDICT_DONE_FILE_ENV = "BTRAIN_VERDICT_DONE_FILE"
export const VERDICT_RETURN_GRACE_MS = 30_000

export function markVerdictReturnedAtExit(env = process.env) {
  const file = env[VERDICT_DONE_FILE_ENV]
  if (env.BTRAIN_PEER_REVIEW !== "1" || !file) return
  process.once("exit", () => {
    try {
      writeFileSync(file, "", { mode: 0o600 })
    } catch {
      // The runner falls back to its grace period.
    }
  })
}
