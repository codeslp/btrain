import { setImmediate as yieldTurn } from "node:timers/promises"
import { ScoutError } from "./contract.mjs"
import { digest } from "./identity.mjs"

// Capture excludes empty anchors. Walk the text without allocating an array
// for every line, and give pending SIGINT callbacks a chance to run.
async function uniqueLine(text, anchor, budget) {
  let match = 0
  for (let start = 0, line = 1; start < text.length; line++) {
    if ((line - 1) % 2048 === 0) {
      if (line > 1) await yieldTurn()
      if (budget.stop()) throw new ScoutError("Relocation interrupted.", 1)
    }
    const end = text.indexOf("\n", start)
    const next = end < 0 ? text.length : end
    if (next > start && digest(text.slice(start, next)) === anchor) {
      if (match) return 0
      match = line
    }
    start = next + 1
  }
  return match
}

// Relocate only a unique identical line. This finds a lead, never a verdict.
export async function refresh(record, reader, budget) {
  let changed = 0
  for (const question of record.questions) {
    for (const ref of question.refs) {
      const file = reader.read(ref.path)
      if (!file || file.hash === ref.hash) continue
      const line = await uniqueLine(file.text, ref.anchor, budget)
      if (budget.stop()) throw new ScoutError("Relocation interrupted.", 1)
      if (line) {
        Object.assign(ref, { line, hash: file.hash })
        changed++
      }
    }
  }
  return changed
}
