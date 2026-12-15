import { randomUUID } from "node:crypto"
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { runSlackCommand } from "../src/brain_train/slack/cli.mjs"

async function install(t, platform, options = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "slack & test-"))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const lines = []
  const out = s => lines.push(s)
  const secret = randomUUID()
  const env = { HOME: home, PATH: "/bin:/space & tools", BTRAIN_SLACK_BOT_TOKEN: secret }
  const run = () => runSlackCommand("listen", { install: true, ...options }, { platform, env,
    repoRoot: home, cliPath: path.join(home, "cli.mjs"), out, err: out })
  const code = await run()
  assert.ok(!lines.join("").includes(secret))
  return { home, code, secret, run, output: lines.join("\n") }
}
test("macOS writes private escaped launchd arguments and prints a load command", async t => {
  const { home, code, secret, run, output } = await install(t, "darwin")
  assert.equal(code, 0)
  await assert.rejects(fs.access(path.join(home, "Library", "LaunchAgents")), { code: "ENOENT" })
  const file = path.join(home, ".btrain", "slack", "services", "com.btrain.slack-listen.plist")
  const body = await fs.readFile(file, "utf8")
  assert.match(output, /launchctl bootstrap/)
  assert.ok(!body.includes(secret))
  assert.match(body, /space &amp; tools/)
  assert.match(body, /<string>listen<\/string>/)
  assert.doesNotMatch(body, /BOT_TOKEN|>private</)
  assert.match(body, /StandardErrorPath/)
  assert.match(body, /StandardOutPath/)
  assert.doesNotMatch(body, /KeepAlive/)
  await fs.chmod(file, 0o644)
  assert.equal(await run(), 0)
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
})
test("Linux prints only a user unit, refuses unsupported platforms or conflicting options", async t => {
  const { code, output } = await install(t, "linux")
  assert.equal(code, 0)
  assert.match(output, /ExecStart=.*"slack" "listen"/)
  assert.doesNotMatch(output, /BOT_TOKEN|=private/)
  assert.equal((await install(t, "win32")).code, 1)
  assert.equal((await install(t, "darwin", { stop: true })).code, 1)
})

test("macOS refuses different files and nonprivate directories", async t => {
  const { home, run } = await install(t, "darwin")
  const dir = path.join(home, ".btrain", "slack", "services")
  const file = path.join(dir, "com.btrain.slack-listen.plist")
  await fs.writeFile(file, "custom")
  assert.equal(await run(), 1)
  assert.equal(await fs.readFile(file, "utf8"), "custom")
  await fs.unlink(file)
  await fs.chmod(dir, 0o755)
  assert.equal(await run(), 1)
  await assert.rejects(fs.access(file), { code: "ENOENT" })
})
