import { scout } from "./scout.mjs"
import { digest } from "./identity.mjs"
import { capture, reader } from "./freshness.mjs"
import { limits, ScoutError } from "./contract.mjs"

export const allowance = { questions: 12, searches: 16, bytes: 8 * limits.totalBytes }

export async function investigate(record, task, context, budget, { previous, criterion, requested } = {}) {
  if (!task?.trim() || /^(?:what about|how about|and|where is|why|explain|does|is)?\s*(?:it|this|that|those|they|them)\b[ ?.]*$/i.test(task)) {
    throw new ScoutError("Name a specific target for this question.")
  }
  const { questions, spend } = record
  if ((!previous && questions.length >= allowance.questions) || spend.searches >= allowance.searches ||
      spend.bytes + limits.totalBytes > allowance.bytes) throw new ScoutError("Investigation allowance exhausted.", 1)
  const fingerprints = new Map()
  const result = await scout({ ...record.options, criterion, task, repo: context.root, scope: record.scope, fingerprints,
    timeoutMs: Math.min(record.options.timeoutMs, Math.max(1, budget.deadline - Date.now())), signal: budget.signal })
  if (budget.stop() || result.incomplete?.some(reason => ["deadline", "cancelled", "child-bytes"].includes(reason))) {
    throw new ScoutError("Discovery interrupted. No revision saved.", 1)
  }
  if (!result.criteria.length) throw new ScoutError("No local criteria to save.")
  const question = previous ?? { id: "q" + (questions.length + 1), parent: questions.at(-1)?.id ?? null,
    taskHash: digest(task), requested, created: record.revision + 1 }
  const inputs = reader(context, record.scope, budget)
  const entry = capture(result, fingerprints, inputs, question)
  if (previous) {
    // Keep independent references for criteria outside this refresh.
    const keep = previous.refs.filter(r => r.keys.some(k => !criterion.includes(k)) && inputs.read(r.path)?.hash === r.hash)
    const merged = new Map(keep.map(r => [r.path, { ...r, keys: r.keys.filter(k => !criterion.includes(k)) }]))
    for (const ref of entry.refs) {
      const old = merged.get(ref.path)
      merged.set(ref.path, old ? { ...ref, keys: [...old.keys, ...ref.keys] } : ref)
    }
    if (merged.size > record.options.limit) entry.warnings.push("Result limit during refresh")
    entry.refs = [...merged.values()].slice(0, record.options.limit)
    entry.keys = previous.keys
    questions[questions.indexOf(previous)] = entry
  } else questions.push(entry)
  spend.searches++
  spend.bytes += result.counts.bytes
  return { ...result.counts, captureBytes: inputs.bytes }
}
