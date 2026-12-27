// Spec 025 FR-11 (T032): `btrain slack listen --install`. Every home folder
// here is temporary, and the launchctl and systemctl first on PATH only record
// that they were called. No test loads, starts or stops a service.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { execFile, execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { runSlackCommand } from "../src/brain_train/slack/cli.mjs"
import { installListener } from "../src/brain_train/slack/install.mjs"
import { withoutLaneScope } from "./helpers/runner-scope.mjs"

const CLI = path.resolve("src/brain_train/cli.mjs")
const LABEL = "btrain.slack-listen"
const uid = process.getuid?.() ?? 501
const posix = { skip: process.platform === "win32" }
const AWKWARD = "a & b <c> \"dq\" 'sq' $v %h back\\slash ünï"

async function fixture(t, name = "home") {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "btrain-slack-install-")))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const home = path.join(root, name)
  const repo = path.join(root, `repo ${name}`)
  await fs.mkdir(home)
  await fs.mkdir(repo)
  const agents = path.join(home, "Library", "LaunchAgents")
  const values = {
    platform: "darwin", home, path: `/usr/bin:${home}/bin`, nodePath: `${home}/node`, cliPath: `${home}/cli.mjs`, workingDirectory: repo, uid,
  }
  return {
    root, home, repo, agents, values,
    file: path.join(agents, `${LABEL}.plist`),
    install: (changes = {}) => installListener({ ...values, ...changes }),
  }
}

const unXml = (text) => text.replace(/&(lt|gt|quot|apos|amp);/g, (_, name) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[name])

/** Read the small part of the plist format that the install writes. */
function parsePlist(text) {
  const tokens = [...text.slice(text.indexOf("<dict>")).matchAll(/<(string|key|integer)>([^<]*)<\/\1>|<(true|false)\/>|<(\/?)(dict|array)>/g)]
  let at = 0
  const value = () => {
    const [, tag, body, flag, , group] = tokens[at++]
    if (flag) return flag === "true"
    if (tag) return tag === "integer" ? Number(body) : unXml(body)
    const items = []
    while (tokens[at][4] !== "/") items.push(value())
    at += 1
    if (group === "array") return items
    return Object.fromEntries(items.flatMap((item, index) => (index % 2 ? [] : [[item, items[index + 1]]])))
  }
  return value()
}

/** Undo systemd's quoting: C escapes and %%, and $$ where variables are read. */
function unSystemd(text, { variables = false } = {}) {
  const plain = text.replace(/\\(["\\])/g, "$1").replaceAll("%%", "%")
  return variables ? plain.replaceAll("$$", "$") : plain
}
const quoted = (line) => [...line.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((match) => match[1])
const tree = async (folder) => (await fs.readdir(folder, { recursive: true })).sort()

describe("spec 025 FR-11: the login service file on macOS", posix, () => {
  it("writes one private launch agent with exact arguments and environment", async (t) => {
    const f = await fixture(t)
    const result = await f.install()
    assert.equal(result.code, 0, result.lines.join("\n"))
    assert.equal(result.file, f.file)
    assert.deepEqual(parsePlist(await fs.readFile(f.file, "utf8")), {
      Label: LABEL,
      ProgramArguments: [f.values.nodePath, f.values.cliPath, "slack", "listen"],
      // launchd starts a job in /, where btrain finds no repository.
      WorkingDirectory: f.repo,
      EnvironmentVariables: { PATH: f.values.path, HOME: f.home },
      RunAtLoad: true,
      KeepAlive: { SuccessfulExit: false },
      ThrottleInterval: 30,
      StandardOutPath: path.join(f.home, ".btrain", "slack", "listen.log"),
      StandardErrorPath: path.join(f.home, ".btrain", "slack", "listen.log"),
    })
    assert.equal((await fs.stat(f.file)).mode & 0o777, 0o600)
    assert.equal((await fs.stat(path.join(f.home, ".btrain", "slack"))).mode & 0o777, 0o700, "launchd does not make the log folder")
    assert.deepEqual(await fs.readdir(f.agents), [`${LABEL}.plist`])
    assert.ok(result.lines.includes(`  launchctl bootstrap gui/${uid} ${f.file}`))
    assert.match(result.lines.join("\n"), /token that btrain slack setup saved/)
    assert.ok(result.lines.some((line) => line.includes(f.file) && !line.includes("launchctl")))
  })

  for (const name of ["a & b <c>", AWKWARD, "-dash", " ends in space "]) {
    it(`gives a valid file for a folder named ${JSON.stringify(name)}`, async (t) => {
      const f = await fixture(t, name)
      const { code, lines } = await f.install()
      assert.equal(code, 0, lines.join("\n"))
      const plist = parsePlist(await fs.readFile(f.file, "utf8"))
      assert.deepEqual(plist.ProgramArguments, [f.values.nodePath, f.values.cliPath, "slack", "listen"])
      assert.deepEqual(plist.EnvironmentVariables, { PATH: f.values.path, HOME: f.home })
      assert.equal(plist.WorkingDirectory, f.repo)
      if (!spawnSync("plutil", ["-help"]).error) {
        execFileSync("plutil", ["-lint", f.file])
        assert.deepEqual(JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", f.file], { encoding: "utf8" })), plist)
      }
      // A shell reads the printed command as these words.
      const command = lines.find((line) => line.includes("launchctl bootstrap"))
      const words = execFileSync("/bin/sh", ["-c", `launchctl() { printf '%s\\n' "$@"; }\n${command}`], { encoding: "utf8" })
      assert.equal(words, `bootstrap\ngui/${uid}\n${f.file}\n`)
    })
  }

  it("keeps a moved btrain home, or the service would use another one", async (t) => {
    const f = await fixture(t)
    const moved = path.join(f.root, "moved & home")
    await f.install({ brainHome: moved })
    const plist = parsePlist(await fs.readFile(f.file, "utf8"))
    assert.deepEqual(plist.EnvironmentVariables, { PATH: f.values.path, HOME: f.home, BRAIN_TRAIN_HOME: moved })
    assert.equal(plist.StandardOutPath, path.join(moved, "slack", "listen.log"))
    assert.deepEqual(await fs.readdir(f.home), ["Library"])
  })

  it("changes nothing the second time", async (t) => {
    const f = await fixture(t)
    await f.install()
    const before = await fs.stat(f.file)
    const { code, lines } = await f.install({ write: () => assert.fail("wrote again") })
    assert.equal(code, 0)
    assert.match(lines.join("\n"), /nothing changed/i)
    assert.match(lines.join("\n"), /launchctl bootstrap/)
    assert.deepEqual([(await fs.stat(f.file)).ino, (await fs.stat(f.file)).mtimeMs], [before.ino, before.mtimeMs])
  })

  it("replaces a file with other content, and says how to unload the old service", async (t) => {
    const f = await fixture(t)
    await fs.mkdir(f.agents, { recursive: true })
    await fs.writeFile(f.file, "<plist>other</plist>")
    const { code, lines } = await f.install()
    assert.equal(code, 0)
    assert.match(lines.join("\n"), /replaced/i)
    assert.ok(lines.includes(`  launchctl bootout gui/${uid}/${LABEL}`))
    assert.equal(parsePlist(await fs.readFile(f.file, "utf8")).Label, LABEL)
  })

  it("writes again when others can change the file, which launchd refuses", async (t) => {
    const f = await fixture(t)
    await f.install()
    await fs.chmod(f.file, 0o666)
    assert.equal((await f.install()).code, 0)
    assert.equal((await fs.stat(f.file)).mode & 0o777, 0o600)
  })

  it("refuses a symlink or a folder in the place of the file", async (t) => {
    const f = await fixture(t)
    await fs.mkdir(f.agents, { recursive: true })
    const target = path.join(f.root, "target")
    await fs.writeFile(target, "keep")
    for (const link of [target, path.join(f.root, "missing")]) {
      await fs.symlink(link, f.file)
      const { code, lines } = await f.install()
      assert.equal(code, 1)
      assert.match(lines.join("\n"), /not a regular file/)
      assert.equal(await fs.readlink(f.file), link)
      await fs.unlink(f.file)
    }
    assert.equal(await fs.readFile(target, "utf8"), "keep")
    await fs.mkdir(f.file)
    assert.equal((await f.install()).code, 1)
    assert.deepEqual(await fs.readdir(f.home), ["Library"], "a refusal makes no folder")
  })

  it("leaves the old file and no draft when a write fails", async (t) => {
    const f = await fixture(t)
    await fs.mkdir(f.agents, { recursive: true })
    await fs.writeFile(f.file, "old")
    const { code, lines } = await f.install({ write: async () => { throw new Error("disk full") } })
    assert.equal(code, 1)
    assert.match(lines.join("\n"), /disk full/)
    assert.equal(await fs.readFile(f.file, "utf8"), "old")
    assert.deepEqual(await fs.readdir(f.agents), [`${LABEL}.plist`])
  })

  it("reports a file in the place of a folder", async (t) => {
    const f = await fixture(t)
    await fs.writeFile(path.join(f.home, "Library"), "file")
    const { code, lines } = await f.install()
    assert.equal(code, 1)
    assert.equal(lines.length, 1)
    assert.deepEqual(await fs.readdir(f.home), ["Library"])
  })

  it("two installs at once leave one complete file", async (t) => {
    const f = await fixture(t)
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) => f.install({ path: `/bin${index}` })))
    assert.deepEqual(results.map((result) => result.code), Array(8).fill(0))
    assert.match(parsePlist(await fs.readFile(f.file, "utf8")).EnvironmentVariables.PATH, /^\/bin[0-7]$/)
    assert.deepEqual(await fs.readdir(f.agents), [`${LABEL}.plist`])
  })

  it("refuses a home folder that is missing or belongs to another user", async (t) => {
    const f = await fixture(t)
    const missing = path.join(f.root, "missing")
    assert.equal((await f.install({ home: missing })).code, 1)
    await assert.rejects(fs.stat(missing), { code: "ENOENT" })
    // As with sudo, where launchd would get a file and a domain of root.
    const { code, lines } = await f.install({ uid: uid + 1 })
    assert.equal(code, 1)
    assert.match(lines.join("\n"), /another user/)
    assert.deepEqual(await fs.readdir(f.home), [])
  })
})

describe("spec 025 FR-11: other platforms and refused values", posix, () => {
  it("prints a systemd user unit on Linux and writes nothing", async (t) => {
    const f = await fixture(t, AWKWARD)
    const before = await tree(f.root)
    const nodePath = "/opt/a & b <c> $v %h ünï/node"
    const { code, lines, file } = await f.install({ platform: "linux", nodePath, write: () => assert.fail("wrote") })
    assert.equal(code, 0, lines.join("\n"))
    assert.equal(file, "")
    assert.deepEqual(await tree(f.root), before)
    const unit = lines.join("\n").split("\n")
    // The whole output is a unit file: what is not a setting is a comment.
    for (const line of unit) assert.match(line, /^($|#|\[(Unit|Service|Install)\]$|[A-Za-z]+=)/)
    const of = (key) => unit.filter((line) => line.startsWith(`${key}=`)).map((line) => line.slice(key.length + 1))
    const [program, ...args] = quoted(of("ExecStart")[0])
    // systemd reads $ in the arguments, but not in the program or Environment.
    assert.deepEqual([unSystemd(program), ...args.map((arg) => unSystemd(arg, { variables: true }))], [nodePath, f.values.cliPath, "slack", "listen"])
    assert.ok(args[0].includes("$$v") && !program.includes("$$"))
    assert.deepEqual(of("Environment").map((line) => unSystemd(quoted(line)[0])), [`PATH=${f.values.path}`, `HOME=${f.home}`])
    assert.equal(of("WorkingDirectory")[0].replaceAll("%%", "%"), f.repo)
    assert.deepEqual(of("Restart"), ["on-failure"])
    assert.ok(Number(of("RestartSec")[0]) >= 30)
    assert.deepEqual(of("KillMode"), ["process"], "the loops that a listener started go on without it")
    assert.match(lines.join("\n"), /~\/\.config\/systemd\/user/)
  })

  it("refuses a repository name that a systemd line cannot hold", async (t) => {
    const f = await fixture(t)
    for (const end of [" ", "\\"]) {
      const workingDirectory = `${f.repo}${end}`
      await fs.mkdir(workingDirectory)
      assert.equal((await f.install({ platform: "linux", workingDirectory })).code, 1)
      assert.equal((await f.install({ workingDirectory })).code, 0)
    }
  })

  it("refuses a Node path that systemd does not run", async (t) => {
    const f = await fixture(t)
    for (const sign of ["'", '"', "\\"]) {
      const { code, lines } = await f.install({ platform: "linux", nodePath: `/opt/a${sign}b/node` })
      assert.equal(code, 1)
      assert.match(lines[0], /Node/)
    }
  })

  it("is not supported on another platform", async (t) => {
    const f = await fixture(t)
    for (const platform of ["win32", "freebsd"]) {
      const { code, lines } = await f.install({ platform })
      assert.equal(code, 1)
      assert.equal(lines.length, 1)
      assert.match(lines[0], new RegExp(`not supported on ${platform}`))
    }
    assert.deepEqual(await fs.readdir(f.home), [])
  })

  it("refuses unusable values before any folder is made", async (t) => {
    const f = await fixture(t)
    const bad = [undefined, "", "relative", "/a\nb", "/a\u0000b", "/a\u007fb", "/a\u0085b", "/a\ufffdb", "/a\ud800b"]
    for (const platform of ["darwin", "linux"]) {
      for (const key of ["home", "path", "nodePath", "cliPath", "workingDirectory", "brainHome"]) {
        for (const value of bad) {
          if (key === "path" && value === "relative") continue
          if (key === "brainHome" && !value) continue
          const { code, lines } = await f.install({ platform, [key]: value })
          assert.equal(code, 1, `${platform} ${key} ${JSON.stringify(value)}`)
          assert.equal(lines.length, 1)
          assert.doesNotMatch(lines[0], /\p{Cc}/u)
        }
      }
      assert.equal((await f.install({ platform, workingDirectory: path.join(f.root, "none") })).code, 1)
    }
    assert.deepEqual(await fs.readdir(f.home), [])
  })
})

describe("spec 025 FR-11: btrain slack listen --install", posix, () => {
  const TOKEN = ["xoxb", "0000", "fake", "install", "token"].join("-")

  async function command(options, f, readers = {}) {
    const out = []
    const err = []
    const code = await runSlackCommand("listen", { _: [], ...options }, {
      repoRoot: f.repo, config: {}, cliPath: CLI,
      env: { HOME: f.home, PATH: "/usr/bin", BTRAIN_SLACK_BOT_TOKEN: TOKEN },
      fetchImpl: () => assert.fail("called Slack"),
      out: (line) => out.push(line), err: (line) => err.push(line), ...readers,
    })
    return { code, out: out.join("\n"), err: err.join("\n") }
  }

  it("refuses --install with any other form, and does neither", async (t) => {
    const f = await fixture(t)
    for (const options of [{ stop: true }, { resume: true }, { "dry-run": true }, { install: "now" }, { install: [true, true] }, { _: ["extra"] }]) {
      const { code, err } = await command({ install: true, ...options }, f)
      assert.equal(code, 1, JSON.stringify(options))
      assert.match(err, /--install/)
    }
    assert.equal((await command({ install: true }, f, { config: null })).code, 1, "not a btrain repository")
    assert.deepEqual(await fs.readdir(f.home), [])
  })

  it("works with the lane of a runner in the options", async (t) => {
    const f = await fixture(t)
    assert.equal((await command({ install: true, lane: "a", repo: f.repo }, f)).code, process.platform === "darwin" || process.platform === "linux" ? 0 : 1)
  })

  it("runs through the real CLI with Slack off, and calls no service manager", { skip: !["darwin", "linux"].includes(process.platform) }, async (t) => {
    const f = await fixture(t, "a & b <c>")
    const bin = path.join(f.root, "bin")
    const called = path.join(f.root, "called")
    await fs.mkdir(bin)
    for (const name of ["launchctl", "systemctl"]) await fs.writeFile(path.join(bin, name), `#!/bin/sh\necho "$0 $*" >> '${called}'\n`, { mode: 0o755 })
    const env = { ...withoutLaneScope(), HOME: f.home, PATH: `${bin}:${process.env.PATH}`, BTRAIN_DASHBOARD_DISABLED: "1", BTRAIN_AGENT: "claude", BTRAIN_SLACK_BOT_TOKEN: TOKEN }
    delete env.BRAIN_TRAIN_HOME
    const run = (...args) => new Promise((resolve) => {
      execFile(process.execPath, [CLI, ...args], { cwd: f.repo, env }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }))
    })
    execFileSync("git", ["init", "-q", f.repo])
    const init = await run("init", f.repo, "--agent", "claude", "--agent", "codex", "--tracked", "--core-only", "--no-hooks")
    assert.equal(init.code, 0, init.stderr)
    await assert.rejects(fs.stat(path.join(f.home, "Library")), { code: "ENOENT" }, "only --install makes a service")
    const secret = path.join(f.home, ".btrain", "slack.json")
    await fs.writeFile(secret, JSON.stringify({ botToken: TOKEN }), { mode: 0o600 })

    const { code, stdout, stderr } = await run("slack", "listen", "--install")
    assert.equal(code, 0, stderr)
    assert.ok(!`${stdout}${stderr}`.includes(TOKEN))
    await assert.rejects(fs.stat(called), { code: "ENOENT" })
    if (process.platform === "linux") {
      assert.match(stdout, /^ExecStart=/m)
      await assert.rejects(fs.stat(path.join(f.home, "Library")), { code: "ENOENT" })
      return
    }
    const text = await fs.readFile(f.file, "utf8")
    assert.ok(!text.includes(TOKEN))
    const plist = parsePlist(text)
    assert.deepEqual(plist.ProgramArguments, [process.execPath, CLI, "slack", "listen"])
    assert.deepEqual(plist.EnvironmentVariables, { PATH: env.PATH, HOME: f.home })

    // Start the program as launchd does. It must get as far as the listener's
    // own checks, and stop there. Without the settings it has no token, so it
    // does not call Slack.
    await fs.unlink(secret)
    const [program, ...args] = plist.ProgramArguments
    const started = spawnSync(program, args, { cwd: plist.WorkingDirectory, env: plist.EnvironmentVariables, encoding: "utf8" })
    assert.equal(started.status, 1)
    assert.match(started.stderr, /btrain slack listen: no operator is set/)
  })
})
