import { createHash } from "node:crypto"
import { realpathSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { git, inventory } from "./git.mjs"
import { ScoutError } from "./contract.mjs"

export const digest = value => createHash("sha256").update(value).digest("hex")

function identity(path) {
  const { dev, ino } = statSync(path, { bigint: true })
  return [path, String(dev), String(ino)]
}

export async function checkout(repo, budget) {
  if (!process.getuid) throw new ScoutError("Private owner identity unavailable.", 1)
  const { root, files, conflicts } = await inventory(repo, budget)
  const common = realpathSync(resolve(root, (await git(root, ["rev-parse", "--git-common-dir"], budget)).replace(/\n$/, "")))
  const owner = process.getuid()
  const binding = digest(JSON.stringify([owner, identity(common), identity(root), "owner-only", "local-policy-v1"]))
  return { root, files: new Set(files), conflicts, common, binding, owner }
}
