import { digest } from "./identity.mjs"

// Relocate only a unique identical line. This finds a lead, never a verdict.
export function refresh(record, reader) {
  let changed = 0
  for (const question of record.questions) {
    for (const ref of question.refs) {
      const file = reader.read(ref.path)
      if (!file || file.hash === ref.hash) continue
      let match = 0
      const lines = file.text.split("\n")
      for (let i = 0; i < lines.length; i++) {
        if (digest(lines[i]) !== ref.anchor) continue
        if (match) { match = 0; break }
        match = i + 1
      }
      if (match) {
        Object.assign(ref, { line: match, hash: file.hash })
        changed++
      }
    }
  }
  return changed
}
