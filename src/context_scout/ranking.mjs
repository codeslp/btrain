// Query-local counts only. The current file's text never enters the ranking pool.
export function fieldRanking(query) {
  const raw = new Set(query.literal.toLowerCase().match(/[a-z0-9]+/g) ?? [])
  const frequencies = new Map()
  const documents = new WeakMap()
  let count = 0, total = 0

  function document(pathWords, size) {
    count++
    total += size
    const tf = new Map()
    function add(term, weight) {
      if (!tf.has(term)) frequencies.set(term, (frequencies.get(term) ?? 0) + 1)
      tf.set(term, (tf.get(term) ?? 0) + weight)
    }
    for (const term of query.terms) if (pathWords.has(term)) add(term, 3)
    function observe(line, matches, declaration, role) {
      const incidental = ["comment", "literal", "import"].includes(role)
      const tokens = new Set(line.toLowerCase().match(/[a-z0-9_]+/g) ?? [])
      for (const term of matches) {
        const literal = raw.has(term) && tokens.has(term)
        add(term, incidental ? 0.15 : (declaration?.has(term) ? 4 : 1) + Number(literal))
      }
    }
    function bind(hit) {
      if (hit) documents.set(hit, { tf, size })
    }
    return { observe, bind }
  }

  // Saturating term frequency with modest length normalization. Keep the
  // leading result and all verification positions fixed when filling the rest.
  function score(hit) {
    const doc = documents.get(hit)
    if (!doc) return 0
    const length = 0.8 + 0.2 * Math.min(4, doc.size * count / total)
    let value = 0
    for (const [term, tf] of doc.tf) {
      const idf = Math.log((count + 1) / (frequencies.get(term) + 0.5))
      value += idf * tf * 2.2 / (tf + 1.2 * length)
    }
    return value
  }

  function select(sources, pool) {
    const linked = new Set(sources.map(h => query.facts.get(h)?.target))
    const slots = sources.filter((h, i) => i && h.kind === "source" && !linked.has(h) && h.basis !== "statement")
    if (!slots.length) return
    const candidates = pool.filter(h => h.kind === "source" && (!sources.includes(h) || slots.includes(h)))
    if (candidates.length <= slots.length) return
    const ranked = candidates.map((hit, i) => ({ hit, value: score(hit), i }))
      .sort((a, b) => b.value - a.value || a.i - b.i)
    // Give the strongest independent file signal one opportunity to recover a miss.
    const challenger = ranked[0]
    if (slots.includes(challenger.hit)) return
    const weakest = ranked.findLast(row => slots.includes(row.hit))
    if (weakest && challenger.value > weakest.value * 1.15) {
      sources[sources.indexOf(weakest.hit)] = challenger.hit
    }
  }
  return { document, select }
}
