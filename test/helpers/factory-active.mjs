// A disposable run that a real tick can move, for spec 029 tests.
import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { readLedger } from "../../src/brain_train/factory/ledger.mjs"
import { runTick } from "../../src/brain_train/factory/tick.mjs"
import { runJob } from "../../src/brain_train/factory/worker.mjs"
import { factoryRun } from "./factory-run.mjs"

export const OWNER = { ".btrain/project.toml": '[agents.runners]\n"claude" = "claude -p"\n"codex-reviewer" = "codex -m x"\n' }
export const BOTH = ["codex-reviewer", "claude-reviewer"]
export const BUILD = 'commit("src/" + Date.now() + ".txt", prompt); finish()'
export const SLOW = 'fs.writeFileSync("src/draft.txt", "half"); fs.appendFileSync(process.env.HOME + "/started", "x"); setInterval(() => {}, 1000)'

export async function active(t, options = {}) {
  const run = await factoryRun(t, { builder: BUILD, reviewers: BOTH, files: OWNER, review: "approve()", hidden: false, ...options })
  const root = path.dirname(path.dirname(run.runDir))
  await fs.writeFile(path.join(root, "active.json"), JSON.stringify({ run: "r1" }))
  run.env = { ...run.env, HOME: root }
  const asked = []
  const launch = (_, args) => { asked.push(args) }
  const tick = (extra = {}) => runTick(root, { env: run.env, launch, free: async () => Infinity, ...extra })
  const work = async () => {
    for (const args of asked.splice(0)) if (args[0] === "work") await runJob(run.runDir, args[4], { env: run.env })
  }
  t.after(async () => { for (const pid of run.pids ?? []) try { process.kill(-pid, "SIGKILL") } catch { /* It ended. */ } })
  // The same object, so that the cleanup above sees `pids`.
  return Object.assign(run, { root, asked, launch, tick, work, ledger: () => readLedger(run.runDir) })
}
export const until = async (test, what) => {
  for (let i = 0; i < 600; i += 1) { if (await test()) return; await new Promise((resolve) => setTimeout(resolve, 50)) }
  throw new Error(`Waited too long for ${what}.`)
}
export const exists = (file) => fs.access(file).then(() => true, () => false)
/** Start a real detached worker, as launchd's tick does. */
export function realWorker(run, job) {
  const worker = new URL("../../src/brain_train/factory/worker.mjs", import.meta.url).href
  const child = spawn(process.execPath, ["-e", `import(${JSON.stringify(worker)}).then((m) => m.runJob(${JSON.stringify(run.runDir)}, ${JSON.stringify(job)}))`], { env: run.env, stdio: "ignore", detached: true })
  ;(run.pids ??= []).push(child.pid)
  return child
}
