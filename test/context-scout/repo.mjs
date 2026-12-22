import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

export function fixture(t, files) {
  const base = mkdtempSync(join(tmpdir(), "scout-"))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const repo = join(base, "repo")
  mkdirSync(repo)
  const env = {
    PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  }
  const git = (...args) => execFileSync("git", ["-c", "maintenance.auto=false", ...args], { cwd: repo, env })
  function write(file, content) {
    const path = join(repo, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  git("init", "-q")
  for (const [file, body] of Object.entries(files)) write(file, body)
  git("add", "-f", ".")
  git("commit", "-qm", "initial")
  return { base, repo, env, git, write }
}
