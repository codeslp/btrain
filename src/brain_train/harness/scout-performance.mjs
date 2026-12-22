#!/usr/bin/env node
// Time each local operation end to end, one new process per run.
// node src/brain_train/harness/scout-performance.mjs [--repo DIR --identifier NAME --question TEXT] [--runs 20] [--files 10000]
// The first launch of each operation is reported apart from the repeats. The
// filesystem cache is not cleared, so "first" is not a cold-disk measurement.
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { arch, cpus, devNull, platform, release, tmpdir, totalmem } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

export const targets = Object.freeze({ startup: 250, identifier: 500, routine: 2000, sources: 5000, history: 15000, reopen: 500 })
const defaultCli = fileURLToPath(new URL("../../context_scout/cli.mjs", import.meta.url))

function gitFor(base, cwd) {
  const env = { PATH: process.env.PATH, HOME: base, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" }
  return (args, input) => execFileSync("git", args, { cwd, env, input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"] })
}

// Mixed JavaScript, TypeScript, Python, Go and Markdown packages with history.
export function monorepo(base, name, { files, commits }) {
  const repo = join(base, name)
  mkdirSync(repo)
  const git = gitFor(base, repo)
  git(["init", "-q"])
  const bodies = [
    ["js", i => `import { log } from "./log.js"\nexport function handleItem${i}(input) {\n  return log(input, ${i})\n}\n`],
    ["ts", i => `export interface Item${i} { id: string }\nexport const buildItem${i} = (id: string): Item${i} => ({ id })\n`],
    ["py", i => `def process_item_${i}(value):\n    return value + ${i}\n`],
    ["go", i => `package item\n\nfunc Item${i}(value int) int {\n\treturn value + ${i}\n}\n`],
    ["md", i => `# Item ${i}\n\nNotes about item ${i}.\n`],
  ]
  const special = [
    ["packages/p0/src/delivery.js", "export function retryDelivery(job) {\n  if (job.attempts > 3) return false\n  return send(job)\n}\n"],
    ["packages/p0/test/delivery.test.js", "import { retryDelivery } from '../src/delivery.js'\ntest('retry delivery', () => assert(retryDelivery({ attempts: 1 })))\n"],
    ["packages/p0/docs/delivery.md", "# Delivery\n\nA failed delivery is retried three times.\n"],
  ]
  const entries = Array.from({ length: files - special.length }, (_, i) => {
    const [extension, body] = bodies[i % bodies.length]
    return [`packages/p${i % 40}/src/item${i}.${extension}`, body(i)]
  })
  const stream = []
  for (let c = 0; c < commits; c++) {
    const message = c === 1 ? "Retry a failed delivery three times" : "Change " + c
    stream.push("commit refs/heads/main", `committer Fixture <fixture@example.invalid> ${1577836800 + c * 60} +0000`, "data " + Buffer.byteLength(message), message)
    const changed = c === 0 ? entries : c === 1 ? special : [[entries[c % entries.length][0], entries[c % entries.length][1] + "\n".repeat(c)]]
    for (const [path, body] of changed) stream.push("M 100644 inline " + path, "data " + Buffer.byteLength(body), body)
  }
  git(["fast-import", "--quiet"], stream.join("\n") + "\n")
  git(["checkout", "-q", "main"])
  return { name, repo, identifier: "retryDelivery", question: "Where is a failed delivery retried?" }
}

export function describe(repo) {
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).trim()
  const sizes = git("ls-tree", "-r", "-l", "HEAD").split("\n").map(row => Number(row.split(/\s+/)[3]) || 0)
  return { revision: git("rev-parse", "HEAD"), commits: Number(git("rev-list", "--count", "HEAD")), paths: sizes.length, bytes: sizes.reduce((a, b) => a + b, 0) }
}

// Nearest-rank percentile, so a reported value is always an observed one.
export function percentile(values, rank) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * rank) - 1)]
}

export function summarize(rows) {
  const [first, ...repeats] = rows
  const ms = repeats.map(row => row.ms)
  return { runs: repeats.length, firstMs: first.ms, medianMs: percentile(ms, 0.5), p95Ms: percentile(ms, 0.95),
    peakMiB: Math.round(Math.max(...rows.map(row => row.rssKiB)) / 1024), bytesRead: Math.max(...rows.map(row => row.bytes)),
    calls: rows.reduce((sum, row) => sum + row.calls, 0), failed: rows.filter(row => row.failed).length,
    incomplete: rows.filter(row => row.incomplete.length).length, reasons: [...new Set(rows.flatMap(row => row.incomplete))].sort() }
}

export function measure({ repo, identifier, question }, { runs = 20, cli = defaultCli } = {}) {
  const base = mkdtempSync(join(tmpdir(), "scout-performance-"))
  try {
    const memory = join(base, "memory"), probe = join(base, "probe.cjs")
    writeFileSync(probe, `process.on("exit", () => require("node:fs").writeFileSync(${JSON.stringify(memory)}, String(process.resourceUsage().maxRSS)))`)
    const env = { PATH: process.env.PATH, HOME: base, CONTEXT_SCOUT_HOME: join(base, "private") }
    function run(args) {
      rmSync(memory, { force: true })
      const started = performance.now()
      const out = spawnSync(process.execPath, ["--require", probe, cli, ...args], { cwd: repo, env, encoding: "utf8", timeout: 30000, maxBuffer: 64 * 1024 * 1024 })
      const ms = Math.round(performance.now() - started)
      // A run stopped by the timeout leaves no memory reading and cut-off output.
      let report = {}, rssKiB = 0, failed = out.status !== 0
      try {
        rssKiB = Number(readFileSync(memory, "utf8"))
        if (out.stdout.startsWith("{")) report = JSON.parse(out.stdout)
      } catch { failed = true }
      return { report, ms, failed, rssKiB, bytes: (report.counts?.bytes ?? 0) + (report.counts?.checkedBytes ?? 0),
        calls: report.counts?.externalCalls ?? 0, incomplete: report.incomplete ?? [] }
    }
    const saved = run(["scout", "--task", question, "--save", "--json"])
    if (saved.failed) throw new Error("Could not save the reference investigation")
    const criteria = ["implementation", "verification", "specification"].flatMap(name => ["--criterion", name])
    const operations = {
      startup: ["--help"],
      identifier: ["scout", "--task", identifier, "--json"],
      routine: ["scout", "--task", question, "--json"],
      sources: ["scout", "--task", question, ...criteria, "--json"],
      history: ["scout", "--task", question, ...criteria, "--history", "--json"],
      reopen: ["show", saved.report.id, "--json"],
    }
    const rows = Object.fromEntries(Object.keys(operations).map(name => [name, []]))
    // Interleave, so drift in machine load reaches every operation.
    for (let i = 0; i <= runs; i++) for (const [name, args] of Object.entries(operations)) rows[name].push(run(args))
    return Object.fromEntries(Object.entries(rows).map(([name, list]) => {
      const result = summarize(list)
      return [name, { ...result, targetMs: targets[name], met: !result.failed && result.p95Ms < targets[name] }]
    }))
  } finally { rmSync(base, { recursive: true, force: true }) }
}

function main() {
  const text = { type: "string" }
  const { values } = parseArgs({ options: { repo: text, identifier: text, question: text, runs: { ...text, default: "20" }, files: { ...text, default: "10000" } } })
  const [runs, files] = [Number(values.runs), Number(values.files)]
  if (![runs, files].every(n => Number.isSafeInteger(n) && n > 3)) throw new Error("Use whole numbers above 3 for --runs and --files.")
  if (values.repo && !(values.identifier && values.question)) throw new Error("Name an --identifier and a --question for --repo.")
  const base = mkdtempSync(join(tmpdir(), "scout-monorepo-"))
  try {
    const checkouts = [monorepo(base, "small", { files: 50, commits: 20 }), monorepo(base, "monorepo", { files, commits: 500 }),
      ...(values.repo ? [{ name: "checkout", repo: values.repo, identifier: values.identifier, question: values.question }] : [])]
    const machine = { os: `${platform()} ${release()}`, arch: arch(), cpu: cpus()[0]?.model, memoryGiB: Math.round(totalmem() / 2 ** 30), node: process.version }
    console.log(JSON.stringify({ machine, checkouts: checkouts.map(item => ({ name: item.name, ...describe(item.repo), operations: measure(item, { runs }) })) }, null, 2))
  } finally { rmSync(base, { recursive: true, force: true }) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
