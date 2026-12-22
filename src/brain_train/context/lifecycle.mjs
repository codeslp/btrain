// Recheck attached references against the current checkout. Opening a receipt
// reads only the files it cites. It starts no search and writes nothing.
import { checkout } from "../../context_scout/identity.mjs"
import { reader } from "../../context_scout/freshness.mjs"
import { budget } from "../../context_scout/limits.mjs"
import { isFeatureEnabled } from "../repo_mode.mjs"
import { claimOf, hasReceiptLines, mergeLines, receiptLines, receiptsFor, sameAgent, supported } from "./receipt.mjs"

const timeoutMs = 5000
const open = new Set(["in-progress", "changes-requested", "needs-review"])
const within = (path, scopes) => scopes.some(scope => path === scope || scope === "." || path.startsWith(scope.replace(/\/$/, "") + "/"))

export async function inspect(repoRoot, { lane, events, now = Date.now() }) {
  const receipts = [], gaps = [], revisit = new Set()
  const spend = { searches: 0, bytes: 0, externalCalls: 0 }
  const attached = receiptsFor(events, claimOf(events))
  if (!attached.length) return { receipts, gaps: ["No local receipt for this claim"], revisit: [], spend, verified: false }
  const resources = budget(timeoutMs)
  const context = await checkout(repoRoot, resources)
  for (const receipt of attached) {
    // A receipt written by another version is withheld, never guessed at.
    if (!supported(receipt)) {
      gaps.push("Receipt withheld · unsupported format")
      continue
    }
    for (const key of Object.keys(spend)) spend[key] += receipt.spend[key] ?? 0
    // The audience is the owner who attached it and the assigned reviewer.
    if (!sameAgent(receipt.owner, lane.owner)) {
      gaps.push("Receipt withheld · the lane owner changed")
      continue
    }
    if (now >= receipt.expiresAt) {
      gaps.push("Receipt withheld · expired")
      continue
    }
    const files = reader(context, receipt.scope, resources)
    const changed = new Set()
    const sources = []
    for (const { hash: recorded, ...source } of receipt.sources) {
      const failed = receipt.failed.includes(source.path)
      const unchanged = files.read(source.path)?.hash === recorded
      if (failed) gaps.push(`${source.id} · reported failing`)
      if (unchanged) sources.push(source)
      else gaps.push(`${source.id} · changed or unavailable`)
      if (failed || !unchanged) source.keys.forEach(key => changed.add(key))
    }
    for (const key of changed) revisit.add(key)
    const added = (lane.lockedFiles ?? []).filter(path => !within(path, receipt.files))
    if (added.length) gaps.push("Outside the researched scope · " + added.join(", "))
    const { files: _files, failed: _failed, investigation: _private, claim: _claim, ...shown } = receipt
    receipts.push({ ...shown, sources })
    gaps.push(...receipt.gaps)
  }
  return { receipts, gaps: [...new Set(gaps)], revisit: [...revisit], spend, verified: false }
}

// Refresh the lane's receipt lines on an owner update while work is open. A
// failed recheck becomes a gap and never blocks the update. The caller supplies
// its section parser and builder, so this module stays independent of core.
// After a rollback nothing refreshes the lines, so the next update drops them.
export async function withReceipt({ repoRoot, config, actor, lane, text, parse, build, readEvents }) {
  if (!sameAgent(actor, lane.owner) || !open.has(lane.status)) return text
  if (!isFeatureEnabled(config, "context_scout")) {
    if (!hasReceiptLines(text)) return text
    const sections = parse(text)
    for (const key of Object.keys(receiptLines({ receipts: [], gaps: [], revisit: [], spend: {} }))) sections[key] = mergeLines(sections[key] ?? [])
    return build(sections)
  }
  const events = await readEvents()
  if (!receiptsFor(events, claimOf(events)).length) return text
  let view
  try {
    view = await inspect(repoRoot, { lane, events })
  } catch {
    view = { receipts: [], gaps: ["Local receipt could not be rechecked"], revisit: [], spend: { searches: 0 } }
  }
  const sections = parse(text)
  for (const [key, lines] of Object.entries(receiptLines(view))) sections[key] = mergeLines(sections[key] ?? [], lines)
  return build(sections)
}
