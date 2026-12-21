import { createHash } from "node:crypto"
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { delimiter, join } from "node:path"
import assert from "node:assert/strict"

export function guard({ base, repo, git, env }) {
  const bin = join(base, "tripwires")
  mkdirSync(bin)
  for (const tool of ["npm", "npx", "curl", "wget", "btrain", "unblocked", "zg", "qmd", "ssh", "monitor"]) {
    writeFileSync(join(bin, tool), '#!/bin/sh\necho called >> "$HOME/dispatch"\nexit 42\n', { mode: 0o755 })
  }
  git("config", "core.fsmonitor", join(bin, "monitor"))
  const snapshot = () => readdirSync(repo, { recursive: true, withFileTypes: true })
    .map(entry => {
      const path = join(entry.parentPath, entry.name)
      return [path, entry.isFile() && createHash("sha256").update(readFileSync(path)).digest("hex")]
    })
  // Fail even if a caller catches a denied network request.
  const preload = join(base, "offline.cjs")
  writeFileSync(preload, `
    function deny() {
      require("node:fs").writeFileSync(require("node:path").join(process.env.HOME, "dispatch"), "network")
      throw new Error("Network disabled in standalone tests")
    }
    require("node:net").Socket.prototype.connect = deny
    globalThis.fetch = deny
  `)
  const before = snapshot()
  return {
    env: { ...env, PATH: bin + delimiter + env.PATH, NODE_OPTIONS: `--require="${preload}"` },
    verify() {
      assert.deepEqual(snapshot(), before)
      assert.equal(readdirSync(base).includes("dispatch"), false)
    },
  }
}
