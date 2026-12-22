// Offline, sequential investigations on caller-owned disposable worktrees.
// Re-read eligible inputs before each route. Never rely on timestamps alone.
import { createHash } from "node:crypto"
import { describeInputs, fuse, inputs, route, screen, shortlist } from "./experiments.mjs"

export function investigation(repo, scopes, embed) {
  const scope = Object.freeze([...scopes])
  let cached, closed = false

  async function lookup(task) {
    if (closed) throw new Error("Investigation closed")
    const fallback = { state: "fallback", scope }
    if (!screen(task) || !embed) return fallback
    const files = await inputs(repo, scope)
    const hash = createHash("sha256")
    for (const [file, text] of files) hash.update(file).update("\0").update(text).update("\0")
    const digest = hash.digest("hex")
    const reuse = digest === cached?.digest
    try {
      if (!reuse) {
        cached = undefined
        const map = describeInputs(files)
        const cards = map.filter(d => d.card)
        if (!cards.length) return fallback
        const vectors = await embed(cards.map(d => d.card))
        if (closed || vectors.length !== cards.length) return fallback
        cached = { digest, map, cards, vectors }
      }
      const { map, cards, vectors } = cached
      const [query] = await embed([task])
      if (closed) return fallback
      const dense = vectors.map((row, i) => ({
        path: cards[i].path, score: row.reduce((sum, x, j) => sum + x * query[j], 0),
      }))
      if (dense.some(d => !Number.isFinite(d.score))) return fallback
      const ranked = dense.sort((a, b) => b.score - a.score).map(d => d.path)
      return { state: reuse ? "reused" : "built", scope: shortlist(map, fuse(route(map, task), ranked)) }
    } catch {
      cached = undefined
      return fallback
    }
  }
  return { route: lookup, close() { closed = true; cached = undefined } }
}
