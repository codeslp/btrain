import { execFileSync } from "node:child_process"
import { devNull } from "node:os"
import { realpathSync } from "node:fs"
import { ScoutError } from "./contract.mjs"

export function git(cwd, args, deadline) {
  return execFileSync("git", ["--literal-pathspecs", "--no-optional-locks", "-c", "core.fsmonitor=false",
    "-c", `core.hooksPath=${devNull}`, ...args], {
    cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    timeout: Math.max(1, deadline - Date.now()), stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1",
      GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
    },
  })
}

export function inventory(repo, deadline) {
  try {
    const root = realpathSync(git(repo, ["rev-parse", "--show-toplevel"], deadline).replace(/\n$/, ""))
    const records = git(root, ["ls-files", "--stage", "-z"], deadline).split("\0")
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
