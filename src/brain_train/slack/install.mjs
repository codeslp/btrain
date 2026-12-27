// Spec 025 FR-11 (T032): `btrain slack listen --install`. On macOS it writes
// one launch agent file and prints the command that loads it. On Linux it
// prints a systemd user unit. It never starts, loads or stops a service, and
// it never reads the Slack token: a token that is only in the shell is not in
// the file, so the service uses the one that `btrain slack setup` saved.

import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

export const SERVICE_LABEL = "btrain.slack-listen"
const UNIT_NAME = "btrain-slack-listen.service"
const RETRY_SECONDS = 30
// Control characters break both formats. U+FFFD is a byte that Node could not
// decode, so the name is already wrong; XML has none of the others.
const UNUSABLE = /[\p{Cc}\p{Cs}\ufffd-\uffff]/u

const TOKEN_NOTE = "The service uses the token that btrain slack setup saved, not one from this shell."

const refuse = (line) => ({ code: 1, lines: [line], file: "" })

function valueProblem({ path: searchPath, brainHome, ...values }) {
  const folders = {
    HOME: values.home,
    "The Node program": values.nodePath,
    "The btrain program": values.cliPath,
    "The repository": values.workingDirectory,
    ...(brainHome ? { BRAIN_TRAIN_HOME: brainHome } : {}),
  }
  for (const [name, value] of Object.entries({ PATH: searchPath, ...folders })) {
    if (typeof value !== "string" || !value) return `${name} is not set.`
    if (UNUSABLE.test(value)) return `${name} has a character that a service file cannot hold.`
    if (name !== "PATH" && !path.isAbsolute(value)) return `${name} is not an absolute path.`
  }
  return ""
}

const xml = (text) => text.replace(/[&<>]/g, (sign) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[sign])
const shellWord = (text) => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`)

function plistText({ args, env, workingDirectory, log }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(workingDirectory)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([name, value]) => `    <key>${name}</key><string>${xml(value)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ThrottleInterval</key><integer>${RETRY_SECONDS}</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`
}

// systemd reads C escapes and % in quoted words. It reads $ only in the
// arguments of ExecStart: a doubled $ in the program or in Environment stays.
const percent = (text) => text.replaceAll("%", "%%")
const quoted = (text) => `"${percent(text).replace(/["\\]/g, "\\$&")}"`

function unitLines({ args: [program, ...args], env, workingDirectory }) {
  return [
    `# Save this text as ~/.config/systemd/user/${UNIT_NAME}`,
    `# Then run: systemctl --user daemon-reload && systemctl --user enable --now ${UNIT_NAME}`,
    `# ${TOKEN_NOTE}`,
    "[Unit]",
    "Description=btrain Slack listener",
    "",
    "[Service]",
    `ExecStart=${[quoted(program), ...args.map((arg) => quoted(arg).replaceAll("$", "$$$$"))].join(" ")}`,
    `WorkingDirectory=${percent(workingDirectory)}`,
    ...Object.entries(env).map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}`),
    "Restart=on-failure",
    `RestartSec=${RETRY_SECONDS}`,
    "# The loops that the listener started go on when it stops.",
    "KillMode=process",
    "",
    "[Install]",
    "WantedBy=default.target",
  ]
}

/** What is in the place of the file: its text, or null when there is nothing. */
async function readInstalled(file) {
  const stat = await fs.lstat(file).catch((error) => {
    if (error.code === "ENOENT") return null
    throw error
  })
  if (!stat) return null
  if (!stat.isFile()) throw new Error(`${file} is not a regular file. Look at it, then remove it.`)
  // launchd refuses a file that others can change.
  return { text: await fs.readFile(file, "utf8"), safe: (stat.mode & 0o022) === 0 }
}

/** The file has all of the text, or it is as it was. */
async function writeWhole(file, text) {
  // launchd reads only names that end in .plist.
  const draft = `${file}.${randomUUID()}.tmp`
  try {
    const handle = await fs.open(draft, "wx", 0o600)
    try {
      await handle.writeFile(text)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.rename(draft, file)
  } catch (error) {
    await fs.rm(draft, { force: true })
    throw error
  }
}

async function installLaunchAgent({ home, uid, brainHome, write, ...service }) {
  if ((await fs.stat(home)).uid !== uid) return refuse("HOME belongs to another user. Run this as yourself, without sudo.")
  const folder = path.join(home, "Library", "LaunchAgents")
  const file = path.join(folder, `${SERVICE_LABEL}.plist`)
  const log = path.join(brainHome || path.join(home, ".btrain"), "slack", "listen.log")
  const text = plistText({ ...service, log })
  const installed = await readInstalled(file)

  // launchd does not make the folder of a log file.
  await fs.mkdir(path.dirname(log), { recursive: true, mode: 0o700 })
  const same = installed?.safe && installed.text === text
  if (!same) {
    await fs.mkdir(folder, { recursive: true })
    await write(file, text)
  }
  const lines = [same ? `Nothing changed: ${file} is up to date.` : `${installed ? "Replaced" : "Wrote"} ${file}`]
  if (installed) lines.push("If the service is loaded, unload it first:", `  launchctl bootout gui/${uid}/${SERVICE_LABEL}`)
  lines.push("Load it with this command:", `  launchctl bootstrap gui/${uid} ${shellWord(file)}`, `Its log is ${log}`, TOKEN_NOTE)
  return { code: 0, lines, file }
}

/**
 * Make the login service of the listener. `workingDirectory` is a btrain
 * repository: a service manager starts a program outside of one, where btrain
 * stops. `brainHome` is set only when the btrain home was moved. Resolves with
 * the exit code, the lines to print, and the file that holds the service.
 */
export async function installListener({ platform, home, path: searchPath, nodePath, cliPath, workingDirectory, brainHome = "", uid, write = writeWhole }) {
  if (platform !== "darwin" && platform !== "linux") return refuse(`--install is not supported on ${platform}. Run btrain slack listen from your own service manager.`)
  const problem = valueProblem({ home, path: searchPath, nodePath, cliPath, workingDirectory, brainHome })
  if (problem) return refuse(problem)
  const service = {
    args: [nodePath, cliPath, "slack", "listen"],
    env: { PATH: searchPath, HOME: home, ...(brainHome ? { BRAIN_TRAIN_HOME: brainHome } : {}) },
    workingDirectory,
  }
  try {
    if (!(await fs.stat(workingDirectory)).isDirectory()) return refuse("The repository is not a folder.")
    if (platform === "darwin") return await installLaunchAgent({ ...service, home, uid, brainHome, write })
    // systemd refuses these in the name of a program, also when they are escaped.
    if (/["'\\]/.test(nodePath)) return refuse("The path of the Node program has a quote or a backslash, which systemd does not run.")
    // systemd has no quotes for this value: it cuts a space at the end and
    // joins the next line after a backslash.
    if (/[\s\\]$/.test(workingDirectory)) return refuse("The name of the repository folder ends in a character that a systemd unit cannot hold.")
    return { code: 0, lines: unitLines(service), file: "" }
  } catch (error) {
    return refuse(error.message)
  }
}
