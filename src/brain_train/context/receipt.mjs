// The lane's copy of a private investigation: permitted references, never
// the private ID, its storage path or source text.
import { digest } from "../../context_scout/identity.mjs"

export const ATTACHED = "context-attached"
export const FAILED = "context-failed"
export const MARK = "[scout]"
const maxLines = 6
const schema = 1

export const sameAgent = (a, b) => Boolean(a) && String(a).toLowerCase() === String(b).toLowerCase()

export const claimOf = events => {
  const claim = events.findLast(event => event.type === "claim")
  return claim ? digest(JSON.stringify(claim)) : ""
}

export function buildReceipt(report, { claim, owner, investigation, question, files }) {
  const revisions = new Map(report.audit.map(item => [item.id, item.origin.revision]))
  return {
    schema, claim, owner, investigation, question, files,
    revision: report.revision, tier: report.tier, expiresAt: report.expiresAt, scope: report.scope, spend: report.spend,
    criteria: report.criteria.map(({ id }) => id),
    sources: report.sources.map(({ id, path, line, kind, keys }) => ({ id, path, line, kind, keys, hash: revisions.get(id) })),
    gaps: report.gaps,
  }
}

export function supported(receipt) {
  return receipt.schema === schema && Boolean(receipt.spend) && Number.isFinite(receipt.expiresAt) &&
    [receipt.sources, receipt.gaps, receipt.files, receipt.scope].every(Array.isArray) &&
    receipt.sources.every(source => typeof source?.path === "string" && Array.isArray(source.keys))
}

// The newest revision of each investigation attached to the current claim.
export function receiptsFor(events, claim) {
  const latest = new Map()
  for (const { type, details } of events) {
    if (type === ATTACHED && details?.receipt?.claim === claim) {
      latest.set(details.receipt.investigation, { ...details.receipt, failed: [] })
    } else if (type === FAILED && details?.claim === claim) {
      for (const receipt of latest.values()) receipt.failed.push(...(details.paths ?? []))
    }
  }
  return [...latest.values()]
}

export const hasReceiptLines = text => String(text ?? "").includes("- " + MARK + " ")

// The review sections that carry receipt lines.
export const receiptSections = ["preflightLines", "whyLines", "gapLines", "reviewAskLines"]

export function receiptLines(view) {
  const { receipts, revisit, gaps, spend } = view
  const cited = receipts.flatMap(receipt => receipt.sources)
  const questions = receipts.map(receipt => receipt.question || "question text not supplied")
  const trim = list => list.length > maxLines
    ? [...list.slice(0, maxLines), (list.length - maxLines) + " more. Run btrain review context --local"] : list
  return {
    preflightLines: receipts.length ? [`Checked ${cited.length} local references (${spend.searches} searches, no provider calls)`] : [],
    whyLines: questions.map(question => "Researched · " + question),
    gapLines: trim(gaps),
    reviewAskLines: [
      ...(revisit.length ? ["Please revisit · " + revisit.join(", ")] : []),
      ...trim([...new Set(cited.map(source => source.path + ":" + source.line))]).map(line => "Verify the lead at " + line),
    ],
  }
}

// Replace earlier receipt lines only. Anything a person wrote stays, and so
// does an unfilled placeholder: a receipt never completes a manual field.
export function mergeLines(existing, lines = []) {
  const manual = existing.filter(line => !line.replace(/^-\s*/, "").startsWith(MARK))
  return [...manual, ...lines.map(line => `- ${MARK} ${line.replace(/\s+/g, " ")}`)]
}
