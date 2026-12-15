// Render or install a user service. Enabling a live listener is separate.
import fs from "node:fs/promises"
import path from "node:path"

const label = "com.btrain.slack-listen"
const xml = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
const quote = value => JSON.stringify(value.replaceAll("%", "%%"))
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'"

export async function installListener({ platform = process.platform, repoRoot, cliPath }, { env, out }) {
  const { HOME, PATH } = env
  const args = [process.execPath, cliPath, "slack", "listen"]
  if (![HOME, PATH, repoRoot, cliPath, process.execPath].every(s => typeof s === "string" && s && !/[\x00-\x1f]/.test(s))
    || ![HOME, repoRoot, cliPath].every(s => path.isAbsolute(s))) throw new Error("Missing or invalid listener paths")
  if (platform === "linux") {
    out(["[Unit]", "Description=btrain Slack listener", "", "[Service]",
      "WorkingDirectory=" + repoRoot.replaceAll("%", "%%"),
      "Environment=" + quote("HOME=" + HOME), "Environment=" + quote("PATH=" + PATH),
      "ExecStart=" + args.map(arg => quote(arg.replaceAll("$", () => "$$"))).join(" "),
      "Restart=on-failure", "RestartSec=15", "", "[Install]", "WantedBy=default.target"].join("\n"))
    return
  }
  if (platform !== "darwin") throw new Error("Listener installation supports macOS and Linux only")
  const dir = path.join(HOME, "Library", "LaunchAgents")
  const file = path.join(dir, label + ".plist")
  const body = [
    '<?xml version="1.0" encoding="UTF-8"?>', '<plist version="1.0"><dict>',
    "<key>Label</key><string>" + label + "</string>",
    "<key>WorkingDirectory</key><string>" + xml(repoRoot) + "</string>",
    "<key>ProgramArguments</key><array>", ...args.map(arg => "<string>" + xml(arg) + "</string>"), "</array>",
    "<key>EnvironmentVariables</key><dict>",
    "<key>HOME</key><string>" + xml(HOME) + "</string>",
    "<key>PATH</key><string>" + xml(PATH) + "</string>", "</dict>",
    "<key>RunAtLoad</key><true/>", "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    "</dict></plist>", "",
  ].join("\n")
  await fs.mkdir(dir, { recursive: true })
  try {
    await fs.writeFile(file, body, { flag: "wx", mode: 0o600 })
  } catch (error) {
    if (error.code !== "EEXIST" || !(await fs.lstat(file)).isFile() || await fs.readFile(file, "utf8") !== body) {
      throw new Error("Could not install the launch agent. Check permissions and any existing file at " + file)
    }
  }
  out("launchctl bootstrap gui/$(id -u) " + shellQuote(file))
}
