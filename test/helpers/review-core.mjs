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
  await appendFile(file, "\nexport { buildLoopRunnerEnv, executeLoopCliRunner, normalizeLoopCliRunner, launchCoordinatorWorker }\n")
  return import(pathToFileURL(file).href)
}
