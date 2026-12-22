import { createHash } from "node:crypto"
import { eligible, scopePath } from "../../context_scout/policy.mjs"

const groups = ["routine", "discovery", "history", "evidence", "reuse", "provider"]
const fields = new Set(["id", "family", "task", "group", "base", "scopes", "files", "observations", "repo"])
const nonempty = x => typeof x === "string" && x.trim().length > 0
function requirePin(ok) {
  if (!ok) throw new Error("Invalid frozen scout input or comparison pin")
}

function checkObservations(value) {
  if (!value || typeof value !== "object") return
  for (const [key, child] of Object.entries(value)) {
    requirePin(!/^(?:expected.*|answer.*|solution.*|labels?|gold.*|score.*)$/i.test(key))
    checkObservations(child)
  }
}

// The independent scorer holds the key. Only digests enter the reader.
export function validate(raw, { readerDigest, keyDigest, scorerDigest, excludedFamilies, allowedBase, policy, discoveryCount = 5, repositories }) {
  for (const digest of [readerDigest, keyDigest, scorerDigest]) requirePin(/^[a-f0-9]{64}$/.test(digest))
  requirePin(new Set([readerDigest, keyDigest, scorerDigest]).size === 3)
  requirePin(createHash("sha256").update(raw).digest("hex") === readerDigest)
  const cases = JSON.parse(raw)
  requirePin([5, 20, 50].includes(discoveryCount))
  requirePin(Array.isArray(cases) && cases.length === 25 + discoveryCount && Array.isArray(excludedFamilies) && nonempty(policy))
  const ids = new Set()
  const families = new Set(excludedFamilies)
  for (const c of cases) {
    requirePin(Object.keys(c).every(k => fields.has(k)) && nonempty(c.id) && nonempty(c.task) && nonempty(c.family))
    requirePin(!ids.has(c.id) && !families.has(c.family))
    ids.add(c.id)
    families.add(c.family)
    if (repositories && c.group === "discovery") {
      requirePin(typeof c.repo === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(c.repo))
      requirePin(Object.hasOwn(repositories, c.id) && repositories[c.id] === c.repo)
    } else requirePin(!Object.hasOwn(c, "repo"))
    const obs = c.observations
    checkObservations(obs)
    requirePin(obs?.policy === policy && Number.isFinite(Date.parse(obs.clock)))
    requirePin(Array.isArray(c.scopes) && c.scopes.every(s => scopePath(s) === s && !s.includes("\\")))
    requirePin(c.group === "history" ? ["reachable", "depth=1"].includes(obs.history) : obs.history === "none")
    if (["history", "discovery"].includes(c.group)) {
      requirePin(!c.files && /^[0-9a-f]{40}$/.test(c.base) && allowedBase(c.base, c.id, c.repo) === true)
    } else {
      requirePin(!c.base && c.files && typeof c.files === "object" && !Array.isArray(c.files))
      for (const [file, text] of Object.entries(c.files)) {
        requirePin(scopePath(file) === file && !file.includes("\\") && eligible(file, c.scopes) && typeof text === "string")
      }
    }
  }
  for (const group of groups) {
    const count = group === "discovery" ? discoveryCount : 5
    requirePin(cases.filter(c => c.group === group).length === count)
  }
  if (discoveryCount === 50) {
    const counts = new Map()
    for (const c of cases) {
      if (c.group === "discovery") counts.set(c.repo, (counts.get(c.repo) ?? 0) + 1)
    }
    requirePin(counts.size === 5 && [...counts.values()].every(n => n === 10))
  }
  return cases
}
