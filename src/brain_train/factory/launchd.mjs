// Spec 029 FR-021, FR-034, FR-035: the launchd entry that starts each tick, and
// the fixed copy of btrain that it runs.

import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { git } from "./clone.mjs"

const exec = promisify(execFile)
const PACKAGE = fileURLToPath(new URL("../../../", import.meta.url))
export const TICK_SECONDS = 300
export const RECOVERY_SECONDS = 900

const domain = () => `gui/${process.getuid()}`
const xml = (text) => String(text).replace(/[&<>]/g, (sign) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[sign])
/** One name for each factory folder, so a rehearsal cannot replace a real run. */
export const labelFor = (root) => `btrain.factory.${createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 10)}`
const plistPath = (label, folder) => path.join(folder, `${label}.plist`)
/**
 * launchd opens the log itself, and it may not write to an external volume. The
 * job then never starts, so logs stay in the home folder of the owner.
 */
export const logFor = (name) => path.join(os.homedir(), "Library", "Logs", "btrain", `${name}.log`)
const agentsFolder = () => path.join(os.homedir(), "Library", "LaunchAgents")

export function plistText({ label, args, env, log, interval = 0 }) {
  const strings = (values) => values.map((value) => `    <string>${xml(value)}</string>`).join("\n")
  // Workers must continue after the tick that started them ends.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${strings(args)}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([key, value]) => `    <key>${xml(key)}</key><string>${xml(value)}</string>`).join("\n")}
  </dict>
  <key>AbandonProcessGroup</key><true/>
  <key>RunAtLoad</key><true/>
${interval ? `  <key>StartInterval</key><integer>${interval}</integer>\n` : ""}  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`
}

/** The few values that a job started by launchd gets. No key or token is one of them. */
export function launchEnv(root, env = process.env) {
  const kept = Object.fromEntries(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG"].filter((name) => env[name]).map((name) => [name, env[name]]))
  return { ...kept, BTRAIN_FACTORY_ROOT: root }
}

export const isLoaded = (label) => exec("launchctl", ["print", `${domain()}/${label}`]).then(() => true, () => false)

/** The exit code in the text of `launchctl print`, or "" while the job can still work. */
export const exitCodeOf = (text) => (/^\tstate = not running$/m.test(text) ? /^\tlast exit code = (\d+)/m.exec(text)?.[1] ?? "" : "")
export const readExitCode = (label) => exec("launchctl", ["print", `${domain()}/${label}`]).then(({ stdout }) => exitCodeOf(stdout), () => "")

export async function removeEntry(label, { folder = agentsFolder() } = {}) {
  await exec("launchctl", ["bootout", `${domain()}/${label}`]).catch(() => {})
  // launchd can need a moment, and a new entry with this name would fail.
  for (let tries = 0; tries < 50 && await isLoaded(label); tries += 1) await new Promise((resolve) => setTimeout(resolve, 100))
  await fs.rm(plistPath(label, folder), { force: true })
  if (await isLoaded(label)) throw new Error(`launchd did not remove ${label}.`)
}

export async function installEntry(entry, { folder = agentsFolder() } = {}) {
  await removeEntry(entry.label, { folder })
  await fs.mkdir(folder, { recursive: true })
  await fs.mkdir(path.dirname(entry.log), { recursive: true, mode: 0o700 })
  await fs.writeFile(plistPath(entry.label, folder), plistText(entry), { mode: 0o600 })
  await exec("launchctl", ["bootstrap", domain(), plistPath(entry.label, folder)])
}

export const tickEntry = (root, cli, env) => ({
  label: labelFor(root), args: [process.execPath, cli, "factory", "tick"], env: launchEnv(root, env), log: logFor(labelFor(root)), interval: TICK_SECONDS,
})

/** FR-037: the separate check. It runs `recover`, which can only start the passes again. */
export const recoveryEntry = (root, cli, env) => {
  const label = `${labelFor(root)}.recover`
  return { label, args: [process.execPath, cli, "factory", "recover"], env: launchEnv(root, env), log: logFor(label), interval: RECOVERY_SECONDS }
}

/** The separate check goes first, or it could bring the passes back. */
export async function removeRunEntries(root) {
  await removeEntry(`${labelFor(root)}.recover`)
  await removeEntry(labelFor(root))
}

/** Why this copy may not run the factory, or "". */
export async function runtimeProblem(dir, commit) {
  const head = await git(dir, ["rev-parse", "HEAD"]).catch(() => "")
  if (head !== commit || path.basename(dir) !== commit) return "The fixed btrain copy is missing or is another version."
  if (await git(dir, ["status", "--porcelain"])) return "The fixed btrain copy was changed."
  return ""
}

/**
 * Copy the committed btrain that runs now, so work on btrain itself cannot
 * change the factory (FR-035). Returns the copy's `cli.mjs`.
 */
export async function pinRuntime(root, { source = PACKAGE } = {}) {
  const commit = await git(source, ["rev-parse", "HEAD"])
  if (await git(source, ["status", "--porcelain", "--", "src", "package.json"])) throw new Error("btrain has uncommitted changes. Commit them first.")
  const dir = path.join(root, "runtime", commit)
  if (await fs.access(dir).then(() => true, () => false)) {
    const problem = await runtimeProblem(dir, commit)
    if (problem) throw new Error(`${problem} Look at ${dir}, then remove it.`)
  } else {
    const draft = `${dir}.${randomUUID().slice(0, 8)}`
    await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 })
    try {
      await git(root, ["clone", "--quiet", "--no-hardlinks", "--no-checkout", "--", source, draft])
      await git(draft, ["checkout", "--quiet", "--detach", commit])
      const { dependencies = {} } = JSON.parse(await fs.readFile(path.join(draft, "package.json"), "utf8"))
      const find = createRequire(path.join(source, "package.json"))
      for (const name of Object.keys(dependencies)) {
        await fs.cp(path.dirname(find.resolve(`${name}/package.json`)), path.join(draft, "node_modules", name), { recursive: true, dereference: true })
      }
      await fs.rename(draft, dir)
    } catch (error) {
      await fs.rm(draft, { recursive: true, force: true })
      throw error
    }
  }
  return path.join(dir, "src", "brain_train", "cli.mjs")
}
