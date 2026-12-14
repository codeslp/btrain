import fs from "node:fs/promises"
import path from "node:path"
import { blob, directory, read, write, hash, valid, policy, revision, relative, exec } from "./storage.mjs"
import { assess, classify, contracts } from "./discovery.mjs"
import { allowedBundle, jar, jarHash, leaseDraft, pin, tlc } from "./model.mjs"
import { adapterPath, importPilot, verify } from "./verify.mjs"
import { getEffectiveFeatureMap } from "../repo_mode.mjs"

const packetFile = (root, id) => path.join(directory(root), "packets", hash(id || "default") + ".json")
const binding = (root, id, lane, p) =>
  hash([
    directory(root),
    id || "",
    lane.lastUpdated,
    lane.reviewBase,
    lane.reviewHead,
    lane.owner,
    lane.reviewer,
    p,
  ])
const issue = (reason) => ({ status: "unverified", reason })

async function evaluate(root, p, options) {
  const local = p.contracts || []
  const { selected, ...assessment } = options.contract
    ? { selected: [], head: await revision(root, options.head || "HEAD"), findings: [] }
    : await assess(root, {
        base: options.base,
        head: options.head,
        objective: options.objective,
        local,
        scan: !options.base,
      })
  const checks = []
  const targets = options.contract ? local.filter((c) => c.id === options.contract) : selected
  if (options.contract && !targets.length) throw Error("No matching staged contract")
  const until = Date.now() + 90000
  for (const c of targets) {
    let result
    if (Date.now() > until) result = issue("Budget exhausted")
    else
      try {
        result = await verify(root, assessment.head, c, { ...options, deadline: until })
      } catch {
        result = issue("Could not verify all required inputs")
      }
    checks.push({ id: c.id, ...result })
  }
  return {
    ...assessment,
    checks,
    status:
      options.contract && checks.length && checks.every((check) => check.status === "candidate")
        ? "candidate"
        : checks.length || assessment.findings.length
          ? "review"
          : "not_applicable",
  }
}

const decisionKey = (id, lane, contract, sha) => hash([id, lane.owner, lane.task, contract, sha])
async function annotate(root, id, lane, assessment) {
  if (!lane || !assessment.head) return
  for (const finding of assessment.findings || []) {
    if (!finding.id) continue
    const key = decisionKey(id, lane, finding.id, assessment.head)
    const decision = await read(path.join(directory(root), "decisions", key + ".json"))
    if (decision) finding.decision = decision
  }
}

export async function reviewPacket(root, config, id, lane, fresh = false) {
  const p = await policy(root, config)
  if (!p) return null
  const assessment =
    lane.reviewBase && lane.reviewHead
      ? await evaluate(root, p, { base: lane.reviewBase, head: lane.reviewHead, objective: lane.task, fresh })
      : issue("Missing review commits")
  await annotate(root, id, lane, assessment)
  const body = { schemaVersion: 1, binding: binding(root, id, lane, p), created: Date.now(), ...assessment }
  const packet = { ...body, digest: hash(body) }
  await write(packetFile(root, id), packet)
  return packet
}
export async function readPacket(root, config, id, lane) {
  const p = await policy(root, config)
  if (!p) return null
  if (["in-progress", "changes-requested"].includes(lane.status)) {
    const finding = classify(
      [
        lane.task,
        lane.delegationPacket?.objective,
        ...(lane.delegationPacket?.acceptance || []),
        ...(lane.lockedFiles || []),
      ].join(" "),
    )
    return { status: "preview", findings: [finding] }
  }
  if (!["needs-review", "ready-for-pr", "pr-review", "ready-to-merge"].includes(lane.status)) return null
  const current = await read(packetFile(root, id))
  if (!current) return issue("Pending formal assessment")
  const { digest, ...body } = current
  if (
    hash(body) !== digest ||
    binding(root, id, lane, p) !== body.binding ||
    Date.now() - body.created >= 86400000 ||
    body.created > Date.now()
  )
    return { status: "stale" }
  if ((body.checks || []).some((c) => Object.values(c.phases || {}).some((ph) => ph.expires <= Date.now())))
    return { status: "stale" }
  if (lane.headBranch && lane.reviewHead) {
    const currentHead = await revision(root, "refs/heads/" + lane.headBranch).catch(() => "")
    if (currentHead !== lane.reviewHead) return { status: "stale" }
  }
  return current
}
export function summary(packet, id) {
  if (!packet) return ""
  const parts = ["Formal advisory: " + packet.status]
  if (packet.head) parts.push("head " + packet.head.slice(0, 12))
  if (packet.digest) parts.push("evidence " + packet.digest.slice(0, 16))
  for (const c of (packet.checks || []).slice(0, 4)) {
    const phases = c.phases || {}
    parts.push(
      c.id +
        ": " +
        c.status +
        ", TLC " +
        (phases.model?.status || "unverified") +
        " (" +
        (phases.model?.distinct || "?") +
        " states, depth " +
        (phases.model?.depth ?? "?") +
        "), pin " +
        (c.pin || "unknown") +
        ", controls " +
        (Object.entries(phases)
          .filter(([name]) => name.startsWith("control"))
          .map(([, phase]) => phase.status)
          .join("/") || "unknown") +
        ", implementation " +
        (phases.implementation?.status || (c.status === "candidate" ? "not_declared" : "unverified")) +
        (Object.values(phases).some((x) => x.reused) ? " (reused)" : ""),
    )
  }
  const findings = packet.findings || []
  if (findings.length)
    parts.push(
      findings.length +
        " signals: " +
        findings
          .slice(0, 3)
          .map((x) => (x.question || x.reason || x.kind) + (x.decision ? " (" + x.decision.action + ")" : ""))
          .join(" / "),
    )
  if (packet.status !== "preview" && packet.status !== "not_applicable") {
    parts.push(
      "Inspect btrain formal show" +
        (id ? " --lane " + id : "") +
        ". Check bounds and missing observations. Include formal " +
        (packet.digest?.slice(0, 16) || "pending") +
        " and accept, defer with reason or request changes in the review summary.",
    )
  }
  return parts.join(" | ")
}
export async function guidance(root, config, id, lane) {
  try {
    return summary(await readPacket(root, config, id, lane), id)
  } catch {
    return "Formal advisory unavailable. No current proof."
  }
}
export async function recordDisposition(root, config, id, lane, details) {
  try {
    const packet = await readPacket(root, config, id, lane)
    if (!packet) return details
    const acknowledged =
      packet.digest && String(details?.summary || "").includes("formal " + packet.digest.slice(0, 16))
    return {
      ...details,
      formal: { status: packet.status, digest: packet.digest, acknowledged: Boolean(acknowledged) },
    }
  } catch {
    return { ...details, formal: { status: "unverified" } }
  }
}

export async function runFormal({ root, config, command, options, lane, actor }) {
  const dir = directory(root)
  const file = path.join(dir, "policy.json")
  const p = await policy(root, config)
  const enabled = getEffectiveFeatureMap(config).formal
  const mode = p ? "advisory" : "off"
  const head = options.head || lane?.reviewHead || "HEAD"
  const base = options.base || lane?.reviewBase
  const id = options.contract
  if (command === "doctor")
    return {
      mode,
      enabled,
      storage: "clone-local",
      contracts: p?.contracts?.map((c) => c.id) || [],
      pilot: !!(await read(path.join(path.dirname(dir), "btrain-formal/profile.json"))),
      verifiedJar: await fs.readFile(jar()).then(
        (b) => hash(b) === jarHash,
        () => false,
      ),
      java: await exec("java", ["-version"], { timeout: 3000 }).then(
        () => true,
        () => false,
      ),
    }
  if (command === "init") {
    if (!["off", "advisory"].includes(options.mode)) throw Error("Choose --mode advisory or off")
    if (options.mode === "advisory" && !enabled) throw Error("Enable the formal feature first")
    const next = { ...(await read(file, {})), schemaVersion: 1, mode: options.mode }
    if (options.apply === true) await write(file, next)
    return { mode: next.mode, applied: options.apply === true, storage: "clone-local" }
  }
  if (!p) return { status: "disabled" }
  if (command === "import") {
    let candidate
    if (options.from === "manifest") {
      const sha = await revision(root, head)
      const c = (await contracts(root, sha)).find((entry) => entry.id === id)
      if (!c || c.source.length !== 1) throw Error("Choose a contract with one pinned source")
      const model = await blob(root, sha, c.model)
      const cfg = await blob(root, sha, c.config)
      const name = model.match(/^-+ MODULE (\w+) -+/m)?.[1]
      const pinned = model.match(/Pinned-hash:\s*([a-f0-9]{64})/)?.[1]
      const controls = c.obligations.map((o) => ({ invariant: o.invariant, replace: o.mutation }))
      if (
        !valid(name) ||
        !pinned ||
        controls.some(
          (o) =>
            !valid(o.invariant) ||
            !Array.isArray(o.replace) ||
            o.replace.length !== 2 ||
            !o.replace.every((v) => typeof v === "string"),
        )
      )
        throw Error("Missing model pins or controls")
      candidate = {
        ...c,
        candidate: true,
        declaration: hash(c),
        source: [{ ...c.source[0], pinned }],
        bundle: { model, cfg, name, controls },
      }
      if (options.adapter === "local") candidate.adapterHash = (await adapterPath(root, id)).adapterHash
      if (options.apply === true && options.head !== sha)
        throw Error("Review the model and specify its full commit SHA with --head before staging")
    } else if (options.from === "local-pilot") candidate = await importPilot(root, options["pilot-runtime"])
    else throw Error("Use --from local-pilot or manifest")
    if (!allowedBundle(candidate.bundle)) throw Error("I/O operators are not supported in formal models")
    const previous = p.contracts?.find((c) => c.id === candidate.id)
    if (previous && hash(previous) !== hash(candidate)) throw Error("Existing candidate differs. Review manually.")
    if (options.apply === true && !previous)
      await write(file, { ...p, contracts: [...(p.contracts || []), candidate] })
    return {
      status: "candidate",
      id: candidate.id,
      pilotRuntime: candidate.pilotRuntime,
      probeSha: candidate.adapterHash,
      applied: options.apply === true,
    }
  }
  if (command === "show") {
    const packet = await readPacket(root, config, options.lane, lane || {})
    if (!packet) return issue("No current packet")
    const checks = (packet.checks || []).filter((c) => !id || c.id === id)
    if (process.env.BTRAIN_PEER_REVIEW === "1" || process.env.BTRAIN_LANE_LOCKED === "1") {
      // The reviewer gets the summary and digest. Raw witnesses and paths stay local.
      return {
        status: packet.status,
        digest: packet.digest,
        head: packet.head,
        summary: summary(packet, options.lane),
      }
    }
    return { ...packet, checks }
  }
  if (["scan", "assess"].includes(command)) {
    const { selected, ...result } = await assess(root, {
      base,
      head,
      local: p.contracts,
      scan: command === "scan",
      objective: lane?.task,
    })
    await annotate(root, options.lane, lane, result)
    return { ...result, contracts: selected.map((c) => c.id) }
  }
  if (command === "check") {
    if (lane?.status === "needs-review" && !options.head && !options.base && !id && !options["probe-sha"])
      return reviewPacket(root, config, options.lane, lane, options.fresh === true)
    return evaluate(root, p, { ...options, base, head })
  }
  if (!["draft", "decide"].includes(command) || !valid(id))
    throw Error("Expected formal command and valid contract identifier")
  if (!actor || actor !== lane?.owner || lane.status !== "in-progress")
    throw Error("Only the active lane owner can author a decision")
  const sha = await revision(root, head)
  const key = decisionKey(options.lane, lane, id, sha)
  const decisionFile = path.join(dir, "decisions", key + ".json")
  if (command === "decide") {
    if (!["model", "covered", "defer", "ordinary"].includes(options.action))
      throw Error("Choose model, covered, defer or ordinary")
    if (options.action !== "model" && (!options.reason || !options.revisit))
      throw Error("Supply --reason and --revisit")
    const source = { path: relative(options.source), heading: options.heading }
    const pinned = await pin(root, sha, source)
    const decision = {
      action: options.action,
      reason: options.reason,
      revisit: options.revisit,
      source,
      pinned,
      id,
      sha,
      actor,
    }
    await write(decisionFile, decision)
    return decision
  }
  const decision = await read(decisionFile)
  if (decision?.action !== "model") throw Error("Confirm the rule with formal decide --action model first")
  const brief = {
    decision,
    required: [
      "actors",
      "state",
      "actions",
      "faults",
      "safety",
      "fairness",
      "bounds",
      "positive witness",
      "mutant",
      "implementation adapter",
    ],
  }
  const draft = path.join(dir, "drafts", key + ".json")
  if (await read(draft)) throw Error("Draft already staged. Preserve and review existing edits.")
  if (options.template !== "lease") {
    await write(draft, brief)
    return { status: "writer_pending", draft, brief }
  }
  const bundle = leaseDraft()
  const { source, pinned } = decision
  bundle.model = bundle.model.replace(
    "EXTENDS",
    () =>
      "\\* Pinned to: " + source.path + " \u00a7 " + source.heading + "\n\\* Pinned-hash: " + pinned + "\nEXTENDS",
  )
  const model = await tlc(bundle)
  const [a, b] = bundle.controls[0].replace
  const control = await tlc({ ...bundle, model: bundle.model.replace(a, b) })
  await write(draft, { brief, bundle, model, control })
  for (const [ext, content] of [
    ["tla", bundle.model],
    ["cfg", bundle.cfg],
  ]) {
    await fs.writeFile(draft + "." + ext, content, { flag: "wx", mode: 0o600 })
  }
  return { status: "candidate", draft, model: model.status, control: control.invariant || control.status }
}
