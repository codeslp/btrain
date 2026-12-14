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
  [/token|session/i, /single.use|consum|expir|replay/i, "Can two consumers succeed or a late use be accepted?"],
  [
    /write|ingest|ledger|delivery|payment|delet|persist|queue/i,
    /crash|replay|retry|retri|concurrent|cancel|duplicate|recover|resume/i,
    "Can interruption and replay duplicate or lose a durable change?",
  ],
]
export function classify(text) {
  const rule = rules.find(([state, hazard]) => state.test(text) && hazard.test(text))
  return rule
    ? { kind: "candidate", question: rule[2] }
    : { kind: "ordinary", reason: "No paired state and failure signal" }
}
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
      !c.runtime?.length ||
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
        : await git(root, "diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", from + "..." + to, "--")
    )
      .split("\0")
      .filter(Boolean)
    const before = await contracts(root, from)
    const after = await contracts(root, to)
    const seen = new Set()
    for (const c of [...local, ...before, ...after]) {
      const key = hash(c)
      if (seen.has(key)) continue
      seen.add(key)
      const matches = footprint(c, paths)
      const semantic =
        paths.includes(manifest) ||
        matches.some((p) => [c.model, c.config, ...c.source.map((s) => s.path)].includes(p))
      if (!scan && !matches.length && !semantic) continue
      // Keep tracked declarations inert, even when their IDs shadow local grants.
      if (!local.includes(c) && local.some((x) => x.id === c.id && x.declaration === key)) continue
      selected.push(c)
      findings.push({ id: c.id, kind: semantic ? "semantic" : "revalidate", paths: matches.slice(0, 30) })
    }
    const source = paths
      .filter((file) => !/(^|\/)(raw|wiki|library|state|\.claude|\.btrain|node_modules|vendor)\//.test(file))
      .filter((p) => /\.(?:[cm]?[jt]sx?|py|rs|go|sql|rb|java|kt|swift|toml|ya?ml)$/i.test(p))
    if (source.length > 150) findings.push({ kind: "unknown", reason: "Source preview limited to 150 files" })
    for (const file of source.slice(0, 150)) {
      const text = scan
        ? await blob(root, to, file)
        : await git(root, "diff", "--no-ext-diff", "--no-textconv", "-U0", from + "..." + to, "--", file)
      const decision = classify(file + " " + text)
      if (decision.kind === "candidate")
        findings.push({ ...decision, paths: [file], id: "risk-" + hash([file, decision.question]).slice(0, 12) })
    }
    const plan = classify(objective)
    if (plan.kind === "candidate") findings.push({ ...plan, id: "objective" })
  } catch {
    findings.push({
      kind: "unknown",
      reason: "Incomplete diff, missing revision or invalid manifest. Inspect the source before review.",
    })
  }
  return { base: from, head: to, selected, findings, changed: paths.length }
}
