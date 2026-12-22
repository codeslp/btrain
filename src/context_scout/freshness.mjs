import { eligible } from "./policy.mjs"
import { digest } from "./identity.mjs"
import { readText } from "./reads.mjs"
import { limits, ScoutError } from "./contract.mjs"

// Only permitted tracked inputs can be displayed. A missing input never
// authorizes returning its old path or using a cached body.
export function reader(context, scope, budget) {
  const cache = new Map()
  let bytes = 0
  return {
    get bytes() { return bytes },
    read(path) {
      if (budget.stop()) throw new ScoutError("Revalidation interrupted.", 1)
      if (cache.has(path)) return cache.get(path)
      if (!context.files.has(path) || !eligible(path, scope)) return
      const data = readText(context.root, path, limits, limits.totalBytes - bytes, undefined, true)
      bytes += data.bytes ?? 0
      const file = data.text ? { hash: data.fingerprint, text: data.text } : null
      cache.set(path, file)
      return file
    },
  }
}

export function capture(result, fingerprints, reader, question) {
  const refs = []
  for (const hit of result.sources) {
    const file = reader.read(hit.path)
    if (!file || file.hash !== fingerprints.get(hit.path)) throw new ScoutError("Source changed during discovery.", 1)
    const text = file.text.split("\n")[hit.line - 1]
    if (!text?.trim()) continue
    refs.push({ path: hit.path, line: hit.line, kind: hit.kind, hash: file.hash, anchor: digest(text),
      keys: result.criteria.filter(c => c.leads.includes(hit.id)).map(c => c.key) })
  }
  return { ...question, refs, keys: result.criteria.map(c => c.key), warnings: result.gaps,
    ...(result.commits?.length && { historyOmitted: true }) }
}
