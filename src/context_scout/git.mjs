import { runChild } from "./limits.mjs"
import { devNull } from "node:os"
import { realpathSync } from "node:fs"
import { ScoutError } from "./contract.mjs"

export function git(cwd, args, limit) {
  return runChild("git", ["--literal-pathspecs", "--no-optional-locks", "-c", "core.fsmonitor=false",
    "-c", `core.hooksPath=${devNull}`, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1",
      GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
    },
  }, limit)
}

export async function inventory(repo, limit) {
  try {
    const root = realpathSync((await git(repo, ["rev-parse", "--show-toplevel"], limit)).replace(/\n$/, ""))
    const records = (await git(root, ["ls-files", "--stage", "-z"], limit)).split("\0")
    const files = []
    let conflicts = false
    for (const record of records) {
      if (!record) continue
      const tab = record.indexOf("\t")
      if (record[tab - 1] !== "0") conflicts = true
      else if (record.startsWith("100")) files.push(record.slice(tab + 1))
    }
    return { root, files, conflicts }
  } catch {
    throw new ScoutError("Cannot read a local Git worktree within the inventory limits.", 1)
  }
}
