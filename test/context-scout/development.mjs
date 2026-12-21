// Public synthetic diagnostics only. Never mix these examples with the held-out pilot.
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { fixture } from "./repo.mjs"

const symbols = [
  ["retryDelivery", "Where is delivery retried?"],
  ["recoverReviewer", "How do we recover a reviewer?"],
  ["validateInvoice", "Where are invoices validated?"],
  ["rebuildIndex", "How do we rebuild the index?"],
  ["composeMessage", "Where do we compose a message?"],
  ["trace_request", "Where is a request traced?"],
  ["openCatalog", "How do I open the catalog?"],
  ["groupPages", "How are pages grouped?"],
  ["decodeEvent", "Where is an event decoded?"],
  ["applyPenalty", "How is a ranking penalty applied?"],
]
const sources = [
  "src/delivery.js", "src/recovery.js", "src/invoice.js", "src/indexer.js", "src/message.js",
  "src/requests.py", "src/catalog.js", "src/pages.js", "src/events.js", "src/ranking.js",
]

function suite() {
  const files = {
    "src/provider.js": "export function retryProvider() {}",
    "src/browser.js": "export function recoverBrowser() {}",
    "src/mailer.js": "export function sendMessage() {}",
    "src/storage.js": "export function groupFiles() {}",
    "src/codec.js": "export function encodeEvent() {}",
    "src/other.js": "export function retryDeliveryLater() {}",
    ".agents/skills/example/SKILL.md": "# Delivery reference",
    ".claude/skills/example/SKILL.md": "# Courier reference",
    ".github/workflows/check.yml": "name: Job trigger",
    ".specify/templates/review.md": "# Review standards",
    ".claude/collab/private.md": "privateMarker",
  }
  const cases = []
  symbols.forEach(([symbol, question], i) => {
    const file = sources[i]
    files[file] = file.endsWith(".py") ? `def ${symbol}(): pass` : `export function ${symbol}() {}`
    cases.push(["identifier", symbol, file], ["question", question, file])
    if (i < 5) {
      files[`docs/${i}.md`] = `# ${symbol}\n${question}`
      cases.push(["absent", symbol + "MissingV9", null])
      cases.push(["docs", `Where is ${symbol} implemented?`, file])
    }
  })
  cases.push(
    ["scope", "Delivery reference", ".agents/skills/example/SKILL.md", ".agents/skills"],
    ["scope", "Courier reference", ".claude/skills/example/SKILL.md", ".claude/skills"],
    ["scope", "Job trigger", ".github/workflows/check.yml", ".github/workflows"],
    ["scope", "Review standards", ".specify/templates/review.md", ".specify"],
    ["scope", "privateMarker", null, ".claude/collab"],
    ["ambiguous", "retry delivery", sources[0]],
    ["ambiguous", "reviewer recovery", sources[1]],
    ["ambiguous", "compose message", sources[4]],
    ["ambiguous", "group pages", sources[7]],
    ["ambiguous", "decode event", sources[8]],
  )
  return { cases, files }
}

export function runDevelopment(cli) {
  const { cases, files } = suite()
  let cleanup
  const f = fixture({ after(fn) { cleanup = fn } }, files)
  try {
    return cases.map(([group, task, expected, scope]) => {
      const args = [cli, "scout", "--json", "--task", task]
      if (scope) args.push("--scope", scope)
      const start = performance.now()
      const run = spawnSync(process.execPath, args, { cwd: f.repo, env: f.env, timeout: 20000 })
      const ms = Math.round(performance.now() - start)
      if (run.status !== 0) throw new Error("Scout failed on " + group)
      const result = JSON.parse(run.stdout)
      const rank = result.sources.findIndex(s => s.path === expected) + 1
      return { group, task, expected, rank, returned: result.sources.length, ms, bytes: run.stdout.length,
        scanned: result.counts.scanned, skipped: result.counts.skipped ?? null }
    })
  } finally {
    cleanup()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cli = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL("../../src/context_scout/cli.mjs", import.meta.url))
  console.log(JSON.stringify(runDevelopment(cli), null, 2))
}
