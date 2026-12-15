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
      "", "[Install]", "WantedBy=default.target"].join("\n"))
    return
  }
  if (platform !== "darwin") throw new Error("Listener installation supports macOS and Linux only")
  const dir = path.join(HOME, ".btrain", "slack", "services")
  const file = path.join(dir, label + ".plist")
  const body = [
    '<?xml version="1.0" encoding="UTF-8"?>', '<plist version="1.0"><dict>',
    "<key>Label</key><string>" + label + "</string>",
    "<key>WorkingDirectory</key><string>" + xml(repoRoot) + "</string>",
    "<key>ProgramArguments</key><array>", ...args.map(arg => "<string>" + xml(arg) + "</string>"), "</array>",
    "<key>EnvironmentVariables</key><dict>",
    "<key>HOME</key><string>" + xml(HOME) + "</string>",
    "<key>PATH</key><string>" + xml(PATH) + "</string>", "</dict>",
    "<key>StandardOutPath</key><string>" + xml(path.join(dir, "listener.log")) + "</string>",
    "<key>StandardErrorPath</key><string>" + xml(path.join(dir, "listener-error.log")) + "</string>",
    "<key>RunAtLoad</key><true/>",
    "</dict></plist>", "",
  ].join("\n")
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const stat = await fs.lstat(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error("Listener service directory must be private to the current user")
  }
  try {
    await fs.writeFile(file, body, { flag: "wx", mode: 0o600 })
  } catch (error) {
    if (error.code !== "EEXIST" || !(await fs.lstat(file)).isFile() || await fs.readFile(file, "utf8") !== body) {
      throw new Error("Could not install the launch agent. Check permissions and any existing file at " + file)
    }
  }
  await fs.chmod(file, 0o600)
  out("launchctl bootstrap gui/$(id -u) " + shellQuote(file))
}
