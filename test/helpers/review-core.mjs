import { appendFile, cp, mkdtemp, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import test from "node:test"

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))

// Expose the internal runner on a throwaway copy only, keeping the core API fixed.
export async function loadRunner(t = test) {
  const root = await mkdtemp(join(tmpdir(), "bt-review-core-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await cp(join(repoRoot, "src"), join(root, "src"), { recursive: true })
  await symlink(join(repoRoot, "node_modules"), join(root, "node_modules"), "junction")
  const file = join(root, "src", "brain_train", "core.mjs")
  // Import the coordinator and lease from the same module graph as the writers.
  await appendFile(file, `
export {
  buildLoopRunnerEnv, executeLoopCliRunner, normalizeLoopCliRunner, updateHandoff,
  authorHistorySinceClaim, getConfiguredAgentNames, normalizeAgentName, readLaneState,
  getLaneHandoffPath, resolveLoopRunner,
}
export { acquireRequestLock, requestLockPath } from "./review/request-lock.mjs"
export { runCoordinatorReviewRound, withRecoveredReviewVerdict } from "./review/continuity.mjs"
`)
  return import(pathToFileURL(file).href)
}
