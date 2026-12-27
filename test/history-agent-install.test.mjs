// scripts/install-handoff-history-launch-agent.sh and
// scripts/register-handoff-watch-path.sh are copied standalone into other repos
// and then run from whatever folder they land in, so they are exercised the way
// those repos run them: real copies, started with bash in a temporary
// repository whose folder name needs quoting, with a temporary HOME, a
// temporary CODEX_HOME and a fake launchctl first on PATH that only writes its
// arguments to a log. The real launchctl and the real home folder are never
// reached, and the child never inherits this process's environment.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const SCRIPTS_DIR = fileURLToPath(new URL("../scripts/", import.meta.url))
const INSTALL_SCRIPT = "install-handoff-history-launch-agent.sh"
const REGISTER_SCRIPT = "register-handoff-watch-path.sh"

// Every character the scripts have to carry through a shell word, a NAME=value
// line and XML text, in one folder name.
const AWKWARD = "sp ace \"dq\" 'sq' $v & <tag> ünïcødé"

const FAKE_LAUNCHCTL = [
  "#!/bin/bash",
  "set -euo pipefail",
  '{ IFS=$\'\\t\'; printf \'%s\\n\' "$*"; } >>"$FAKE_LAUNCHCTL_LOG"',
  'if [ "${1:-}" = "print" ]; then',
  '  target="${2:-}"',
  '  case ",${FAKE_LAUNCHCTL_ACTIVE_LABELS:-}," in',
  '    *",${target##*/},"*) exit 0 ;;',
  "  esac",
  "  exit 1",
  "fi",
  "exit 0",
  "",
].join("\n")

function run(file, args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd, env, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") {
        reject(error)
        return
      }
      resolve({ code: error ? error.code : 0, stdout, stderr })
    })
  })
}

async function workspace(t, { slug = "install_paths_test", repoName = `repo ${AWKWARD}` } = {}) {
  // Realpath: the scripts report folders through `pwd`, which resolves
  // /var/folders to /private/var/folders on macOS.
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "btrain-history-agent-")))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  const home = path.join(root, `home ${AWKWARD}`)
  const codexHome = path.join(root, `codex ${AWKWARD}`)
  const configDir = path.join(codexHome, "collab", slug)
  const label = `com.codeslp.handoff-history.${slug.replace(/_/g, "-")}`
  const launchAgents = path.join(home, "Library", "LaunchAgents")
  const space = {
    root,
    slug,
    label,
    home,
    codexHome,
    configDir,
    launchAgents,
    repoDir: path.join(root, repoName),
    plistPath: path.join(launchAgents, `${label}.plist`),
    settingsPath: path.join(configDir, "handoff-history-agent.env"),
    watchListPath: path.join(configDir, "handoff-watch-paths.txt"),
    statePath: path.join(configDir, "handoff-history-state.json"),
    historyPath: path.join(root, `history ${AWKWARD}`, "HANDOFF_HISTORY.md"),
    launchctlLog: path.join(root, "launchctl.log"),
    binDir: path.join(root, "fake-bin"),
  }

  await fs.mkdir(path.join(space.repoDir, "scripts"), { recursive: true })
  for (const name of [INSTALL_SCRIPT, REGISTER_SCRIPT]) {
    await fs.copyFile(path.join(SCRIPTS_DIR, name), path.join(space.repoDir, "scripts", name))
  }
  await fs.mkdir(space.binDir, { recursive: true })
  await fs.writeFile(path.join(space.binDir, "launchctl"), FAKE_LAUNCHCTL, "utf8")
  await fs.chmod(path.join(space.binDir, "launchctl"), 0o755)
  await fs.writeFile(space.launchctlLog, "", "utf8")
  await fs.mkdir(space.home, { recursive: true })
  return space
}

function scriptEnv(space, extra) {
  return {
    PATH: [space.binDir, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HOME: space.home,
    CODEX_HOME: space.codexHome,
    HANDOFF_AGENT_REPO_SLUG_OVERRIDE: space.slug,
    HANDOFF_HISTORY_AGENT_PLIST_PATH_OVERRIDE: space.plistPath,
    NODE_PATH_OVERRIDE: process.execPath,
    FAKE_LAUNCHCTL_LOG: space.launchctlLog,
    ...extra,
  }
}

function runScript(space, name, { args = [], env = {}, cwd = space.repoDir } = {}) {
  return run("/bin/bash", [path.join(space.repoDir, "scripts", name), ...args], {
    cwd,
    env: scriptEnv(space, env),
  })
}

const runInstall = (space, env = {}) => runScript(space, INSTALL_SCRIPT, { env })

async function launchctlCalls(space) {
  const text = await fs.readFile(space.launchctlLog, "utf8")
  return text.split("\n").filter(line => line !== "").map(line => line.split("\t"))
}

// The install runs the register script first, which asks launchctl whether the
// agent is already running before the install boots it out and back in.
function expectedCalls(space, { legacyLabel = "" } = {}) {
  const domain = `gui/${process.getuid()}`
  const legacy = step => (legacyLabel ? [step] : [])
  return [
    ["print", `${domain}/${space.label}`],
    ...legacy(["print", `${domain}/${legacyLabel}`]),
    ...legacy(["bootout", `${domain}/${legacyLabel}`]),
    ["bootout", `${domain}/${space.label}`],
    ["bootstrap", domain, space.plistPath],
    ["kickstart", "-k", `${domain}/${space.label}`],
  ]
}

// The watch list and the settings file are both line based, so both readers
// insist on one record per line: a missing line break shows up as a joined
// value rather than as a silently shorter list.
async function watchList(filePath) {
  const text = await fs.readFile(filePath, "utf8")
  return text.split("\n").filter(line => line !== "")
}

async function settings(filePath) {
  const text = await fs.readFile(filePath, "utf8")
  const lines = text.split("\n")
  assert.equal(lines.pop(), "", `settings file does not end with a line break: ${JSON.stringify(text)}`)
  return Object.fromEntries(lines.map(line => {
    const at = line.indexOf("=")
    assert.notEqual(at, -1, `settings line without a name: ${line}`)
    return [line.slice(0, at), line.slice(at + 1)]
  }))
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }

function unescapeXml(text) {
  return text.replace(/&([^;&]*);/g, (whole, entity) => {
    if (entity.startsWith("#x")) {
      return String.fromCodePoint(Number.parseInt(entity.slice(2), 16))
    }
    if (entity.startsWith("#")) {
      return String.fromCodePoint(Number(entity.slice(1)))
    }
    assert.ok(entity in ENTITIES, `unknown XML entity ${whole}`)
    return ENTITIES[entity]
  })
}

// A plist is a small XML dialect, so the test walks the tags itself instead of
// matching the values with a regex: an unbalanced document, stray text or a
// bare & fails here rather than in launchd.
function plistTokens(xml) {
  const body = xml
    .replace(/^<\?xml[^>]*\?>\s*/, "")
    .replace(/^<!DOCTYPE[^>]*>\s*/, "")
  const pattern = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:\s[^>]*)?)(\/?)>([^<]*)/g
  const tokens = []
  let consumed = 0
  let match = pattern.exec(body)
  while (match !== null) {
    assert.equal(match.index, consumed, `text outside a tag: ${JSON.stringify(body.slice(consumed, match.index))}`)
    consumed = pattern.lastIndex
    tokens.push({ close: match[1] === "/", name: match[2], selfClosing: match[4] === "/", text: match[5] })
    match = pattern.exec(body)
  }
  assert.equal(consumed, body.length, `text outside a tag: ${JSON.stringify(body.slice(consumed))}`)
  return tokens
}

function parsePlist(xml) {
  const tokens = plistTokens(xml)
  let index = 0

  const close = name => {
    const token = tokens[index]
    assert.ok(token?.close && token.name === name, `expected </${name}> at token ${index}`)
    index += 1
  }

  const value = () => {
    const token = tokens[index]
    assert.ok(token && !token.close, `expected a value at token ${index}`)
    index += 1
    if (token.name === "true" || token.name === "false") {
      assert.ok(token.selfClosing, `<${token.name}> is not self-closing`)
      return token.name === "true"
    }
    if (token.name === "string") {
      assert.doesNotMatch(
        token.text,
        /&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/,
        `unescaped & in a <string>: ${token.text}`,
      )
      close("string")
      return unescapeXml(token.text)
    }
    if (token.name === "array") {
      const items = []
      while (!tokens[index]?.close) {
        items.push(value())
      }
      close("array")
      return items
    }
    if (token.name === "dict") {
      const dict = {}
      for (;;) {
        const next = tokens[index]
        assert.ok(next, "unterminated <dict>")
        if (next.close) {
          break
        }
        assert.equal(next.name, "key", `expected <key> inside <dict>, found <${next.name}>`)
        index += 1
        close("key")
        dict[unescapeXml(next.text)] = value()
      }
      close("dict")
      return dict
    }
    if (token.name === "plist") {
      const root = value()
      close("plist")
      return root
    }
    throw new Error(`unexpected <${token.name}> at token ${index - 1}`)
  }

  const root = value()
  assert.equal(index, tokens.length, "trailing tags after the plist")
  return root
}

// plutil is the reader launchd itself uses. It only exists on macOS, so it
// confirms the document when it is there and is skipped when it is not.
async function plutilPlist(plistPath) {
  const plutil = "/usr/bin/plutil"
  try {
    await fs.access(plutil)
  } catch {
    return null
  }
  const lint = await run(plutil, ["-lint", plistPath], { env: { PATH: "/usr/bin:/bin" } })
  assert.equal(lint.code, 0, `${lint.stdout}${lint.stderr}`)
  const json = await run(plutil, ["-convert", "json", "-o", "-", plistPath], { env: { PATH: "/usr/bin:/bin" } })
  assert.equal(json.code, 0, `${json.stdout}${json.stderr}`)
  return JSON.parse(json.stdout)
}

async function readPlist(space) {
  const parsed = parsePlist(await fs.readFile(space.plistPath, "utf8"))
  const viaPlutil = await plutilPlist(space.plistPath)
  if (viaPlutil !== null) {
    assert.deepEqual(viaPlutil, parsed, "plutil read the plist differently than the test did")
  }
  return parsed
}

function expectedPlist(space, historyPath) {
  return {
    Label: space.label,
    RunAtLoad: true,
    KeepAlive: true,
    WorkingDirectory: space.repoDir,
    EnvironmentVariables: {
      HANDOFF_HISTORY_PATH: historyPath,
      HANDOFF_WATCH_CONFIG_PATH: space.watchListPath,
      HANDOFF_HISTORY_STATE_PATH: space.statePath,
    },
    ProgramArguments: [
      process.execPath,
      path.join(space.repoDir, "scripts", "handoff-history-watcher.mjs"),
    ],
    StandardOutPath: path.join(space.configDir, "handoff-history-agent.log"),
    StandardErrorPath: path.join(space.configDir, "handoff-history-agent.err.log"),
  }
}

const exists = async filePath => {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

describe("handoff history launch agent, install", () => {
  it("installs from an awkward folder name, then installs again with no variables set", async t => {
    const space = await workspace(t)

    const first = await runInstall(space, { HANDOFF_HISTORY_PATH_OVERRIDE: space.historyPath })
    assert.equal(first.code, 0, `${first.stdout}${first.stderr}`)
    assert.ok(first.stdout.includes(`Installed and started ${space.label}\n`), first.stdout)
    assert.ok(first.stdout.includes(`Plist: ${space.plistPath}\n`), first.stdout)
    assert.ok(first.stdout.includes(`History: ${space.historyPath}\n`), first.stdout)
    assert.ok(first.stdout.includes(`Watch list: ${space.watchListPath}\n`), first.stdout)

    assert.deepEqual(await readPlist(space), expectedPlist(space, space.historyPath))
    assert.deepEqual(await watchList(space.watchListPath), [space.repoDir])
    assert.deepEqual(await settings(space.settingsPath), {
      HANDOFF_HISTORY_PATH: space.historyPath,
      HANDOFF_WATCH_CONFIG_PATH: space.watchListPath,
    })
    assert.deepEqual(await launchctlCalls(space), expectedCalls(space))

    // The second run is handed no history variable at all: the path has to come
    // back out of the settings file the first run wrote.
    const second = await runInstall(space)
    assert.equal(second.code, 0, `${second.stdout}${second.stderr}`)
    assert.ok(second.stdout.includes(`History: ${space.historyPath}\n`), second.stdout)
    assert.deepEqual(await readPlist(space), expectedPlist(space, space.historyPath))
    assert.deepEqual(await watchList(space.watchListPath), [space.repoDir])
    assert.deepEqual(await settings(space.settingsPath), {
      HANDOFF_HISTORY_PATH: space.historyPath,
      HANDOFF_WATCH_CONFIG_PATH: space.watchListPath,
    })

    // Both writes rename a temporary file into place and leave nothing behind.
    assert.deepEqual((await fs.readdir(space.configDir)).sort(), [
      "handoff-history-agent.env",
      "handoff-watch-paths.txt",
    ])
    assert.deepEqual(await fs.readdir(space.launchAgents), [`${space.label}.plist`])
  })

  it("takes the history path from the environment and never runs text from the settings file", async t => {
    const space = await workspace(t)
    const marker = path.join(space.root, "executed.txt")
    const injected = `${space.root}/never run $(touch "${marker}") \`touch "${marker}"\`; touch "${marker}"`

    await fs.mkdir(space.configDir, { recursive: true })
    await fs.writeFile(space.settingsPath, [
      `PATH=${space.root}/nowhere`,
      `HANDOFF_HISTORY_PATH=${injected}`,
      `HANDOFF_WATCH_CONFIG_PATH=${space.watchListPath}`,
      `rm -rf ${space.root}`,
      "HANDOFF_HISTORY_PATH_OVERRIDE=/also-ignored",
      "",
    ].join("\n"), "utf8")

    const result = await runInstall(space)
    assert.equal(result.code, 0, `${result.stdout}${result.stderr}`)
    assert.equal(await exists(marker), false, "the settings file was executed")
    assert.ok(result.stdout.includes(`History: ${injected}\n`), result.stdout)

    const plist = await readPlist(space)
    assert.equal(plist.EnvironmentVariables.HANDOFF_HISTORY_PATH, injected)
    assert.deepEqual(await settings(space.settingsPath), {
      HANDOFF_HISTORY_PATH: injected,
      HANDOFF_WATCH_CONFIG_PATH: space.watchListPath,
    })
    assert.equal(await exists(marker), false, "the settings file was executed")

    // A plain HANDOFF_HISTORY_PATH in the environment is the documented way to
    // seed the first install, and the settings file still wins over it.
    const seeded = await workspace(t)
    const seededRun = await runInstall(seeded, { HANDOFF_HISTORY_PATH: seeded.historyPath })
    assert.equal(seededRun.code, 0, `${seededRun.stdout}${seededRun.stderr}`)
    assert.deepEqual(await readPlist(seeded), expectedPlist(seeded, seeded.historyPath))
  })

  for (const [shape, quote] of [["bare", ""], ["double quotes", '"'], ["single quotes", "'"]]) {
    it(`reads a settings file whose value is written with ${shape}`, async t => {
      const space = await workspace(t)
      await fs.mkdir(space.configDir, { recursive: true })
      await fs.writeFile(space.settingsPath, [
        `HANDOFF_HISTORY_PATH=${quote}${space.historyPath}${quote}`,
        `HANDOFF_WATCH_CONFIG_PATH=${quote}${space.watchListPath}${quote}`,
        "",
      ].join("\n"), "utf8")

      const result = await runInstall(space)
      assert.equal(result.code, 0, `${result.stdout}${result.stderr}`)
      assert.deepEqual(await readPlist(space), expectedPlist(space, space.historyPath))
      assert.deepEqual(await settings(space.settingsPath), {
        HANDOFF_HISTORY_PATH: space.historyPath,
        HANDOFF_WATCH_CONFIG_PATH: space.watchListPath,
      })
    })
  }

  it("finds its own repo when the folder it sits in starts with a hyphen", async t => {
    const space = await workspace(t, { repoName: `-dash repo ${AWKWARD}` })
    // `bash -- <relative path>` is how a repo folder named with a leading hyphen
    // reaches $0, and the script has to read that as a path, not as options.
    const result = await run("/bin/bash", ["--", path.join(path.basename(space.repoDir), "scripts", INSTALL_SCRIPT)], {
      cwd: space.root,
      env: scriptEnv(space, { HANDOFF_HISTORY_PATH_OVERRIDE: space.historyPath }),
    })
    assert.equal(result.code, 0, `${result.stdout}${result.stderr}`)
    assert.deepEqual(await readPlist(space), expectedPlist(space, space.historyPath))
    assert.deepEqual(await watchList(space.watchListPath), [space.repoDir])
  })

  it("refuses a history path with a line break before it writes anything", async t => {
    const space = await workspace(t)
    const broken = `${space.root}/two\nlines/HANDOFF_HISTORY.md`

    const fresh = await runInstall(space, { HANDOFF_HISTORY_PATH_OVERRIDE: broken })
    assert.notEqual(fresh.code, 0, fresh.stdout)
    assert.match(fresh.stderr, /line break/)
    assert.equal(await exists(space.configDir), false, "a refused run created the settings folder")
    assert.equal(await exists(space.plistPath), false, "a refused run created the plist")
    assert.deepEqual(await launchctlCalls(space), [])

    const installed = await runInstall(space, { HANDOFF_HISTORY_PATH_OVERRIDE: space.historyPath })
    assert.equal(installed.code, 0, `${installed.stdout}${installed.stderr}`)
    const before = {
      settings: await fs.readFile(space.settingsPath, "utf8"),
      plist: await fs.readFile(space.plistPath, "utf8"),
      calls: await launchctlCalls(space),
    }

    const again = await runInstall(space, { HANDOFF_HISTORY_PATH_OVERRIDE: broken })
    assert.notEqual(again.code, 0, again.stdout)
    assert.match(again.stderr, /line break/)
    assert.equal(await fs.readFile(space.settingsPath, "utf8"), before.settings)
    assert.equal(await fs.readFile(space.plistPath, "utf8"), before.plist)
    assert.deepEqual(await launchctlCalls(space), before.calls)

    // The folder to watch goes into a line-based list too.
    const watched = await workspace(t)
    const refused = await runInstall(watched, {
      HANDOFF_HISTORY_PATH_OVERRIDE: watched.historyPath,
      WATCH_REPO_PATH_OVERRIDE: `${watched.root}/two\nlines`,
    })
    assert.notEqual(refused.code, 0, refused.stdout)
    assert.match(refused.stderr, /line break/)
    assert.equal(await exists(watched.configDir), false, "a refused run created the settings folder")
  })

  it("finds its own repo from a relative path when CDPATH is set", async t => {
    const space = await workspace(t)
    const result = await run("/bin/bash", [path.join("scripts", INSTALL_SCRIPT)], {
      cwd: space.repoDir,
      env: scriptEnv(space, { HANDOFF_HISTORY_PATH_OVERRIDE: space.historyPath, CDPATH: space.repoDir }),
    })
    assert.equal(result.code, 0, `${result.stdout}${result.stderr}`)
    assert.deepEqual(await readPlist(space), expectedPlist(space, space.historyPath))
  })

  it("keeps the installed plist when the new one cannot be written", async t => {
    if (process.getuid() === 0) {
      t.skip("root ignores folder permissions")
      return
    }
    const space = await workspace(t)
    const installed = await runInstall(space, { HANDOFF_HISTORY_PATH_OVERRIDE: space.historyPath })
    assert.equal(installed.code, 0, `${installed.stdout}${installed.stderr}`)
    const before = await fs.readFile(space.plistPath, "utf8")

    // Restored inside the test: the workspace cleanup cannot empty a folder it
    // is not allowed to write to.
    await fs.chmod(space.launchAgents, 0o555)
    try {
      const failed = await runInstall(space, {
        HANDOFF_HISTORY_PATH_OVERRIDE: path.join(space.root, "other history", "HANDOFF_HISTORY.md"),
      })
      assert.notEqual(failed.code, 0, failed.stdout)
      assert.equal(await fs.readFile(space.plistPath, "utf8"), before, "the plist was half written")
      assert.deepEqual(await fs.readdir(space.launchAgents), [`${space.label}.plist`])
    } finally {
      await fs.chmod(space.launchAgents, 0o755)
    }
  })

  it("reads the older settings file with the same reader and migrates its watch list", async t => {
    const space = await workspace(t, { slug: "btrain" })
    const legacyDir = path.join(space.codexHome, "collab", "ai_sales_brain_train")
    const legacyWatchList = path.join(legacyDir, "handoff-watch-paths.txt")
    const oldRepos = [path.join(space.root, `old repo ${AWKWARD}`), path.join(space.root, "another old repo")]

    await fs.mkdir(legacyDir, { recursive: true })
    await fs.writeFile(
      path.join(legacyDir, "handoff-history-agent.env"),
      `HANDOFF_HISTORY_PATH="${space.historyPath}"\nHANDOFF_WATCH_CONFIG_PATH=${legacyWatchList}\n`,
      "utf8",
    )
    // The watch list of an older install has no line break at its end.
    await fs.writeFile(legacyWatchList, oldRepos.join("\n"), "utf8")

    const result = await runInstall(space)
    assert.equal(result.code, 0, `${result.stdout}${result.stderr}`)
    assert.deepEqual(await readPlist(space), expectedPlist(space, space.historyPath))
    assert.deepEqual(await watchList(space.watchListPath), [space.repoDir, ...oldRepos])
    assert.deepEqual(await watchList(legacyWatchList), [...oldRepos, space.repoDir])
    assert.deepEqual(
      await launchctlCalls(space),
      expectedCalls(space, { legacyLabel: "com.codeslp.handoff-history.ai-sales-brain-train" }),
    )

    // A second install repeats neither path in either list.
    const again = await runInstall(space)
    assert.equal(again.code, 0, `${again.stdout}${again.stderr}`)
    assert.deepEqual(await watchList(space.watchListPath), [space.repoDir, ...oldRepos])
    assert.deepEqual(await watchList(legacyWatchList), [...oldRepos, space.repoDir])
  })
})

describe("handoff history launch agent, register", () => {
  it("registers a folder named with a leading hyphen once, after a list with no line break", async t => {
    const space = await workspace(t)
    const folder = "-dash repo & <x>"
    const target = path.join(space.root, folder)
    const already = path.join(space.root, "already watched")
    await fs.mkdir(target, { recursive: true })
    await fs.mkdir(space.configDir, { recursive: true })
    await fs.writeFile(space.watchListPath, already, "utf8")

    const first = await runScript(space, REGISTER_SCRIPT, { args: [folder], cwd: space.root })
    assert.equal(first.code, 0, `${first.stdout}${first.stderr}`)
    assert.ok(first.stdout.includes(`Registered handoff watch path: ${target}\n`), first.stdout)
    assert.ok(first.stdout.includes(`Watch list: ${space.watchListPath}\n`), first.stdout)
    assert.deepEqual(await watchList(space.watchListPath), [already, target])

    const second = await runScript(space, REGISTER_SCRIPT, { args: [folder], cwd: space.root })
    assert.equal(second.code, 0, `${second.stdout}${second.stderr}`)
    assert.deepEqual(await watchList(space.watchListPath), [already, target])

    // The folder is only ever a watch-list line, never a command.
    assert.deepEqual(await launchctlCalls(space), [
      ["print", `gui/${process.getuid()}/${space.label}`],
      ["print", `gui/${process.getuid()}/${space.label}`],
    ])
  })

  it("restarts a running agent and keeps the awkward repo path on one line", async t => {
    const space = await workspace(t)
    const result = await runScript(space, REGISTER_SCRIPT, {
      env: { FAKE_LAUNCHCTL_ACTIVE_LABELS: space.label },
    })
    assert.equal(result.code, 0, `${result.stdout}${result.stderr}`)
    assert.deepEqual(await watchList(space.watchListPath), [space.repoDir])
    assert.deepEqual(await launchctlCalls(space), [
      ["print", `gui/${process.getuid()}/${space.label}`],
      ["kickstart", "-k", `gui/${process.getuid()}/${space.label}`],
    ])
  })

  it("registers the folder it was given, not one that cd reads out of the environment", async t => {
    const space = await workspace(t)
    const elsewhere = path.join(space.root, "elsewhere")
    // `cd -- -` means the previous folder, and CDPATH is searched before the
    // current folder for a plain relative name.
    for (const folder of ["-", "plain"]) {
      await fs.mkdir(path.join(space.root, folder), { recursive: true })
      await fs.mkdir(path.join(elsewhere, folder), { recursive: true })
      const result = await runScript(space, REGISTER_SCRIPT, {
        args: [folder],
        cwd: space.root,
        env: { OLDPWD: elsewhere, CDPATH: elsewhere },
      })
      assert.equal(result.code, 0, `${result.stdout}${result.stderr}`)
    }
    assert.deepEqual(await watchList(space.watchListPath), [
      path.join(space.root, "-"),
      path.join(space.root, "plain"),
    ])
  })

  it("refuses a folder name that ends with a line break instead of watching its neighbour", async t => {
    const space = await workspace(t)
    await fs.mkdir(path.join(space.root, "repo"))
    await fs.mkdir(path.join(space.root, "repo\n"))
    const result = await runScript(space, REGISTER_SCRIPT, { args: [path.join(space.root, "repo\n")] })
    assert.notEqual(result.code, 0, result.stdout)
    assert.match(result.stderr, /line break/)
    assert.equal(await exists(space.watchListPath), false)
  })

  it("refuses a repo path with a line break", async t => {
    const space = await workspace(t)
    const result = await runScript(space, REGISTER_SCRIPT, {
      env: { WATCH_REPO_PATH_OVERRIDE: `${space.root}/two\nlines` },
    })
    assert.notEqual(result.code, 0, result.stdout)
    assert.match(result.stderr, /line break/)
    assert.equal(await exists(space.watchListPath), false, "a refused run created the watch list")
  })
})
