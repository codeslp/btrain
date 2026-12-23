import { realpathSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { git, inventory } from "./git.mjs"
import { ScoutError } from "./contract.mjs"
import { digest } from "./digest.mjs"

export { digest }

function identity(path) {
  const { dev, ino } = statSync(path, { bigint: true })
  return [path, String(dev), String(ino)]
}

async function bind(root, budget) {
  if (!process.getuid) throw new ScoutError("Private owner identity unavailable.", 1)
  const common = realpathSync(resolve(root, (await git(root, ["rev-parse", "--git-common-dir"], budget)).replace(/\n$/, "")))
  const owner = process.getuid()
  return { common, owner, binding: digest(JSON.stringify([owner, identity(common), identity(root), "owner-only", "local-policy-v1"])) }
}

export async function checkout(repo, budget) {
  const { root, files, conflicts } = await inventory(repo, budget)
  return { root, files: new Set(files), conflicts, ...await bind(root, budget) }
}

// Which checkout a folder belongs to now, without listing its files.
export async function locate(repo, budget) {
  const root = realpathSync((await git(repo, ["rev-parse", "--show-toplevel"], budget)).replace(/\n$/, ""))
  return { root, ...await bind(root, budget) }
}
