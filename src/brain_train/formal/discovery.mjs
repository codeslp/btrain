import { git, revision, blob, relative, valid, hash } from "./storage.mjs"

const manifest = "specs/tla/contracts.json"
const rules = [
  [
    /lease|claim|worker/i,
    /retry|retri|two|acknowledge|renew|expir|concurrent/i,
    "Can the previous holder complete after another worker takes over?",
  ],
  [
    /approv|review|permission|publish|publication|owner/i,
    /stale|chang|revoke|interrupt|concurrent|recover/i,
    "Can an old approval authorize a changed write?",
  ],
  [
    /token|session/i,
    /single.use|consum|expir|replay/i,
    "Can two consumers succeed or a late use be accepted?",
  ],
  [
    /write|ingest|ledger|delivery|payment|delet|persist|queue/i,
    /crash|replay|retry|retri|concurrent|cancel|duplicate|recover|resume/i,
    "Can interruption and replay duplicate or lose a durable change?",
  ],
]
export function publicFinding(finding) {
  const question = rules.find((rule) => rule[2] === finding.question)?.[2]
  const labels = {
    semantic: "Review changed obligations",
    revalidate: "Revalidate mapped inputs",
    ordinary: "Ordinary tests",
    candidate: "Inspect uncovered risk",
  }
  const action = finding.decision?.action
  return (
    (question ||
      (Object.hasOwn(labels, finding.kind) ? labels[finding.kind] : "Clarify incomplete assessment")) +
    (["model", "covered", "defer", "ordinary"].includes(action) ? " (" + action + ")" : "")
  )
}
export function classify(text) {
  return classifyAll(text)[0] || { kind: "ordinary", reason: "No paired state and failure signal" }
}
export function classifyAll(text) {
  return rules
    .filter(([state, hazard]) => state.test(text) && hazard.test(text))
    .map(([, , question]) => ({ kind: "candidate", question }))
}
// Test edits describe risks but do not create runtime behavior to model.
// They still count when a contract declares them as inputs.
const testFile = (file) =>
  /(^|\/)(tests?|__tests__)\//.test(file) || /(\.(test|spec)\.[^./]+|_test\.(go|py)|(^|\/)test_[^/]+\.py)$/.test(file)
export function footprint(c, paths) {
  const match = [
    ...(c.source || []).map((s) => s.path),
    ...(c.runtime || []),
    ...(c.dependencies || []),
    c.model,
    c.config,
    ...(c.harness || []),
    c.executableModel,
  ].filter(Boolean)
  return paths.filter(
    (p) =>
      match.some((m) => p === m || p.startsWith(m + "/")) ||
      (c.fallback || []).some((prefix) => p.startsWith(prefix)),
  )
}
export async function contracts(root, sha) {
  if (!(await git(root, "ls-tree", sha, "--", manifest))) return []
  const data = JSON.parse(await blob(root, sha, manifest))
  if (data.schemaVersion !== 1 || !Array.isArray(data.contracts)) throw Error("Invalid formal manifest")
  const ids = new Set()
  for (const c of data.contracts) {
    if (
      c.bundle !== undefined ||
      c.adapterHash !== undefined ||
      !valid(c.id) ||
      ids.has(c.id) ||
      !c.source?.length ||
      !Array.isArray(c.runtime) ||
      !c.runtime.length ||
      !Array.isArray(c.source) ||
      c.source.some((s) => typeof s.heading !== "string" || !s.heading.trim()) ||
      !Array.isArray(c.obligations) ||
      ["dependencies", "fallback", "harness"].some((k) => c[k] !== undefined && !Array.isArray(c[k])) ||
      ["pilotRuntime", "declaration", "command", "adapter", "executable"].some((k) => Object.hasOwn(c, k)) ||
      !c.obligations?.length
    )
      throw Error("Invalid contract")
    if (c.executableModel !== undefined) relative(c.executableModel)
    ids.add(c.id)
    for (const file of [
      c.model,
      c.config,
      ...c.source.map((s) => s.path),
      ...c.runtime,
      ...(c.dependencies || []),
      ...(c.harness || []),
    ])
      relative(file)
    for (const dir of c.fallback || []) relative(dir.replace(/\/$/, ""))
  }
  return data.contracts
}
export async function assess(root, { head = "HEAD", base, scan = false, local = [], objective = "" } = {}) {
  const findings = [],
    selected = []
  let paths = [],
    from,
    to
  try {
    to = await revision(root, head)
    from = scan ? to : await revision(root, base)
    paths = (
      scan
        ? await git(root, "ls-tree", "-rz", "--name-only", to)
        : await git(
            root,
            "diff",
            "--no-ext-diff",
            "--no-renames",
            "--name-only",
            "-z",
            from + "..." + to,
            "--",
          )
    )
      .split("\0")
      .filter(Boolean)
    const before = await contracts(root, from)
    const after = await contracts(root, to)
    const all = [...local, ...before, ...after]
    const callers = new Map()
    const modules = new Map()
    for (const contract of all) {
      for (const file of [...contract.runtime, ...(contract.dependencies || [])]) {
        const name = file
          .split("/")
          .at(-1)
          .replace(/\.[^.]+$/, "")
        if (!modules.has(name)) modules.set(name, new Set())
        modules.get(name).add(contract.id)
      }
    }
    const seen = new Set()
    const risks = new Map()
    const source = paths
      .filter((file) => !/(^|\/)(raw|wiki|library|state|\.claude|\.btrain|node_modules|vendor)\//.test(file))
      .filter((p) => /\.(?:[cm]?[jt]sx?|py|rs|go|sql|rb|java|kt|swift|toml|ya?ml)$/i.test(p))
    if (source.length > 150) findings.push({ kind: "unknown", reason: "Source preview limited to 150 files" })
    for (const file of source.slice(0, 150)) {
      const text = scan
        ? await blob(root, to, file)
        : await git(root, "diff", "--no-ext-diff", "--no-textconv", "-U0", from + "..." + to, "--", file)
      // Match imports conservatively by module stem, including removed callers.
      for (const match of text.matchAll(/\b(?:from|import|require)\s*\(?\s*["']?([.\w/-]+)/g)) {
        const stem = match[1]
          .replace(/\.(?:[cm]?[jt]sx?|py)$/, "")
          .split(/[./]/)
          .at(-1)
        for (const id of modules.get(stem) || []) {
          if (!callers.has(id)) callers.set(id, new Set())
          callers.get(id).add(file)
        }
      }
      if (testFile(file)) continue
      for (const decision of classifyAll(file + " " + text))
        risks.set(decision.question, [...(risks.get(decision.question) || []), file])
    }
    // One task per question. The machine can hold a rule for each behavior.
    for (const [question, files] of risks)
      findings.push({ kind: "candidate", question, paths: files, id: "risk-" + hash(question).slice(0, 12) })
    for (const c of all) {
      const key = hash(c)
      if (seen.has(key)) continue
      seen.add(key)
      const matches = [...new Set([...footprint(c, paths), ...(callers.get(c.id) || [])])]
      const semantic =
        paths.includes(manifest) ||
        matches.some((p) => [c.model, c.config, ...c.source.map((s) => s.path)].includes(p))
      if (!scan && source.length <= 150 && !matches.length && !semantic) continue
      // Keep tracked declarations inert, even when their IDs shadow local grants.
      if (!local.includes(c) && local.some((x) => x.id === c.id && x.declaration === key)) continue
      selected.push(c)
      findings.push({ id: c.id, kind: semantic ? "semantic" : "revalidate", paths: matches.slice(0, 30) })
    }
    for (const [index, plan] of classifyAll(objective).entries()) {
      const id = index === 0 ? "objective" : "objective-" + hash(plan.question).slice(0, 12)
      findings.push({ ...plan, id })
    }
  } catch {
    for (const contract of local) if (!selected.includes(contract)) selected.push(contract)
    findings.push({
      kind: "unknown",
      reason: "Incomplete diff, missing revision or invalid manifest. Inspect the source before review.",
    })
  }
  return {
    base: from,
    head: to,
    selected,
    findings,
    changed: paths.length,
    ...(findings.length ? {} : { reason: "No mapped input or paired risk signal changed" }),
  }
}
