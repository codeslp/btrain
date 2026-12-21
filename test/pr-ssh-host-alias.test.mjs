import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { resolveBranchHeadRepository, resolvePrRepository, resolvePushedHeadSha, resolveSshRemoteUrl } from "../src/brain_train/pr-flow.mjs"

const exec = promisify(execFile)

// A remote such as `git@github-work:owner/repo.git` names an SSH host alias
// from ~/.ssh/config (`Host github-work` / `HostName github.com`). ssh reads
// that file from the account's real home directory, not $HOME, so the test
// puts a stand-in `ssh` first on PATH that answers `ssh -G` the same way.
async function withFakeSsh(aliases, fn, { ghHosts = [] } = {}) {
  const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-fake-ssh-"))
  const log = path.join(binDir, "calls.log")
  const cases = Object.entries(aliases)
    .map(([alias, host]) => `    ${alias}) echo "hostname ${host}"; echo "port 22";;`)
    .join("\n")
  await fs.writeFile(path.join(binDir, "ssh"), `#!/bin/sh
echo "$@" >> "${log}"
[ "$1" = "-G" ] || exit 255
host="$3"
case "$host" in
${cases}
    fail-host) exit 255;;
    *) echo "hostname $host"; echo "port 22";;
esac
`, { mode: 0o755 })
  // gh's logged-in hosts decide which hosts are kept as written; the test's
  // own config directory keeps the developer's out of it.
  const ghConfig = path.join(binDir, "gh-config")
  await fs.mkdir(ghConfig)
  await fs.writeFile(path.join(ghConfig, "hosts.yml"), (ghHosts || []).map((host) => `${host}:\n    user: test\n`).join(""))
  const previous = { PATH: process.env.PATH, GH_CONFIG_DIR: process.env.GH_CONFIG_DIR, GH_HOST: process.env.GH_HOST }
  process.env.PATH = `${binDir}${path.delimiter}${previous.PATH}`
  process.env.GH_CONFIG_DIR = ghConfig
  delete process.env.GH_HOST
  try {
    return await fn({ calls: async () => (await fs.readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean) })
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await fs.rm(binDir, { recursive: true, force: true })
  }
}

async function hasRealSsh() {
  try {
    await exec("ssh", ["-G", "--", "localhost"])
    return true
  } catch {
    return false
  }
}

const REAL_SSH = await hasRealSsh()

describe("SSH host aliases in remote URLs", () => {
  it("resolves an scp-style alias to the host ssh connects to", async () => {
    await withFakeSsh({ "github-btrain": "github.com" }, async () => {
      assert.equal(await resolveSshRemoteUrl("git@github-btrain:codeslp/btrain.git"), "git@github.com:codeslp/btrain.git")
    })
  })

  it("resolves an ssh:// alias and keeps the user, port and path", async () => {
    await withFakeSsh({ "gh-work": "github.com" }, async () => {
      assert.equal(await resolveSshRemoteUrl("ssh://git@gh-work:2222/o/r.git"), "ssh://git@github.com:2222/o/r.git")
      assert.equal(await resolveSshRemoteUrl("git+ssh://git@gh-work/o/r.git"), "git+ssh://git@github.com/o/r.git")
    })
  })

  it("leaves non-SSH remotes, unresolvable hosts and option-like hosts alone", async () => {
    await withFakeSsh({}, async ({ calls }) => {
      assert.equal(await resolveSshRemoteUrl("https://github.com/o/r.git"), "https://github.com/o/r.git")
      assert.equal(await resolveSshRemoteUrl("/srv/git/r.git"), "/srv/git/r.git")
      assert.equal(await resolveSshRemoteUrl("git@fail-host:o/r.git"), "git@fail-host:o/r.git")
      assert.equal(await resolveSshRemoteUrl("git@-oProxyCommand=x:o/r.git"), "git@-oProxyCommand=x:o/r.git")
      const seen = await calls()
      assert.ok(seen.every((line) => !line.includes("ProxyCommand")), "an option-like host never reaches ssh")
      assert.ok(seen.every((line) => !line.includes("github.com/o/r")), "an https remote never reaches ssh")
    })
  })

  it("maps GitHub's SSH-over-HTTPS endpoint back to github.com and never looks up github.com", async () => {
    await withFakeSsh({ "github-443": "ssh.github.com", "github.com": "ssh.github.com" }, async ({ calls }) => {
      assert.equal(await resolveSshRemoteUrl("git@github-443:o/r.git"), "git@github.com:o/r.git")
      assert.equal(await resolveSshRemoteUrl("git@github.com:o/r.git"), "git@github.com:o/r.git")
      assert.ok((await calls()).every((line) => !line.endsWith(" github.com")), "github.com is already the repository host")
    })
  })

  it("keeps the host as written when ssh connects to an IP address", async () => {
    await withFakeSsh({ "ghe-ip": "10.1.2.3", "ghe-ip6": "2001:db8::1" }, async () => {
      assert.equal(await resolveSshRemoteUrl("git@ghe-ip:o/r.git"), "git@ghe-ip:o/r.git")
      assert.equal(await resolveSshRemoteUrl("git@ghe-ip6:o/r.git"), "git@ghe-ip6:o/r.git")
    })
  })

  it("resolves an ssh+git:// alias", async () => {
    await withFakeSsh({ "gh-work": "github.com" }, async () => {
      assert.equal(await resolveSshRemoteUrl("ssh+git://git@gh-work/o/r.git"), "ssh+git://git@github.com/o/r.git")
    })
  })

  // Real ssh lowercases the host it prints, so only a parsed `hostname` line
  // can turn the mixed-case host into the lowercase one.
  it("reads the real ssh -G output", { skip: !REAL_SSH && "ssh is not installed" }, async () => {
    assert.equal(await resolveSshRemoteUrl("git@BTRAIN-Test-No-Such-Alias:o/r.git"), "git@btrain-test-no-such-alias:o/r.git")
  })

  it("keeps a host gh is logged in to, or $GH_HOST, as written whatever its HostName", async () => {
    await withFakeSsh({ "ghe.internal": "ssh.ghe.internal", "ghe.example": "ssh.ghe.example" }, async ({ calls }) => {
      assert.equal(await resolveSshRemoteUrl("git@ghe.internal:acme/widgets.git"), "git@ghe.internal:acme/widgets.git")
      process.env.GH_HOST = "ghe.example"
      assert.equal(await resolveSshRemoteUrl("git@ghe.example:acme/widgets.git"), "git@ghe.example:acme/widgets.git")
      assert.deepEqual(await calls(), [], "a known GitHub host is never looked up")
    }, { ghHosts: ["ghe.internal"] })
  })

  it("matches a pushed head and its repository through an aliased remote", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-ssh-alias-head-"))
    try {
      const bare = path.join(root, "remote.git")
      const work = path.join(root, "work")
      await exec("git", ["init", "-q", "--bare", "-b", "main", bare])
      await exec("git", ["init", "-q", "-b", "main", work])
      await exec("git", ["-C", work, "-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "init"])
      await exec("git", ["-C", work, "remote", "add", "origin", bare])
      await exec("git", ["-C", work, "push", "-q", "-u", "origin", "main"])
      const sha = (await exec("git", ["-C", work, "rev-parse", "HEAD"])).stdout.trim()
      await exec("git", ["-C", work, "remote", "set-url", "origin", "git@gh-alias:acme/widgets.git"])
      await withFakeSsh({ "gh-alias": "ghe.internal" }, async () => {
        assert.equal(await resolvePushedHeadSha(work, "main", "ghe.internal/acme/widgets"), sha)
        assert.equal(await resolvePushedHeadSha(work, "main", "gh-alias/acme/widgets"), "", "the alias is not the repository host")
        assert.equal(await resolveBranchHeadRepository(work, "main"), "ghe.internal/acme/widgets")
      })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it("names the real GitHub repository for a checkout whose origin uses an alias", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-ssh-alias-repo-"))
    try {
      await exec("git", ["init", "-q", repo])
      await exec("git", ["-C", repo, "remote", "add", "origin", "git@github-btrain:codeslp/btrain.git"])
      await withFakeSsh({ "github-btrain": "github.com" }, async () => {
        assert.equal(await resolvePrRepository(repo), "github.com/codeslp/btrain")
      })
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })
})
