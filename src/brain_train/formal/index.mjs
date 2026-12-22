import { migrate } from "./migration.mjs"
import { machineDraft } from "./machine.mjs"
import { pending, planningInstruction, writerPlan } from "./writer.mjs"
import { readWorkflowEvents, withFileLock } from "../core.mjs"
import fs from "node:fs/promises"
import path from "node:path"
import {
  blob,
  directory,
  secure,
  read,
  write,
  hash,
  valid,
  policy,
  revision,
  relative,
  exec,
} from "./storage.mjs"
import { assess, classify, contracts, publicFinding, footprint } from "./discovery.mjs"
import { allowedBundle, jar, jarHash, leaseDraft, pin, ruleSection, tlc } from "./model.mjs"
import { adapterPath, importPilot, verify } from "./verify.mjs"
import { getEffectiveFeatureMap } from "../repo_mode.mjs"

const packetFile = (root, id) => path.join(directory(root), "packets", hash(id || "default") + ".json")
const binding = (root, id, lane, p) =>
  hash([
    directory(root),
    id || "",
    lane.lastUpdated,
    lane.claimId,
    lane.task,
    lane.headBranch,
    lane.reviewBase,
    lane.reviewHead,
    lane.owner,
    lane.reviewer,
    p,
  ])
const issue = (reason) => ({ status: "unverified", reason })

async function evaluate(root, p, options) {
  const started = Date.now()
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
  const budget = Number(options["budget-ms"] ?? 90000)
  if (!Number.isSafeInteger(budget) || budget < 1) throw Error("Invalid formal budget")
  const until = Math.min(started + Math.min(budget, 90000), options.deadline ?? Infinity)
  for (const c of targets) {
    let result
    if (options.signal?.aborted) result = { status: "cancelled" }
    else if (Date.now() >= until) result = { status: "budget_exhausted" }
    else
      try {
        const impacts = assessment.findings.filter((f) => f.id === c.id).flatMap((f) => f.paths || [])
        const unmapped = impacts.filter((file) => !footprint(c, [file]).length)
        const uncertain = unmapped.length > 0 || assessment.findings.some((f) => f.kind === "unknown")
        result = await verify(root, assessment.head, c, {
          ...options,
          deadline: until,
          uncertain,
        })
        if (uncertain) result.uncertain = true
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

// The owner also acts on a change request, and decisions expire with each commit.
const authoring = (lane) => ["in-progress", "changes-requested"].includes(lane?.status)
const decisionKey = (id, lane, contract, sha) => hash([id, lane.owner, lane.task, contract, sha])
async function writerClaim(root, config, id, lane) {
  const events = await readWorkflowEvents(root, config, id)
  const claim = events.findLast((event) => event.type === "claim")
  if (!claim) throw Error("No active writer claim")
  return hash([claim, lane.owner, lane.task, [...(lane.lockedFiles || [])].sort()])
}

function writerDraft(root, key, decision) {
  const name = decision.claim ? hash([key, decision.claim, decision.base]) : key
  return path.join(directory(root), "drafts", name + ".json")
}

// Returns the draft only while its record and generated files are unchanged.
async function matchingDraft(file, digest) {
  try {
    const draft = await read(file)
    if (!draft || hash(draft) !== digest) return null
    for (const [ext, content] of [
      ["tla", draft.bundle.model],
      ["cfg", draft.bundle.cfg],
    ]) {
      const target = file + "." + ext
      await secure(target)
      if ((await fs.readFile(target, "utf8")) !== content) return null
    }
    return draft
  } catch {
    return null
  }
}

// An interrupted author may leave a complete draft without its decision.
// Finish the same submission. Never adopt a draft that a decision already
// covers, because its contents must have changed since then.
async function resumeDraft(file, prior, decisionFile, decision, supplied) {
  const saved = await read(decisionFile)
  if (saved?.proposalDigest && saved.claim === decision.claim) return null
  if (hash(prior.bundle?.mapping ?? null) !== hash(supplied.mapping)) return null
  if (hash(prior.brief?.decision ?? null) !== hash(decision)) return null
  const digest = hash(prior)
  if (!(await matchingDraft(file, digest))) return null
  await write(decisionFile, { ...decision, proposalDigest: digest })
  return {
    status: prior.status,
    draft: file,
    resumed: true,
    model: prior.model.status,
    control: prior.control.invariant || prior.control.status,
  }
}

async function annotate(root, config, id, lane, assessment) {
  let claim
  if (!lane || !assessment.head) return
  for (const finding of assessment.findings || []) {
    if (!finding.id) continue
    const key = decisionKey(id, lane, finding.id, assessment.head)
    const decision = await read(path.join(directory(root), "decisions", key + ".json"))
    if (!decision) continue
    if (decision.proposalDigest) {
      // A private candidate is evidence of an authoring attempt only. Never
      // promote it or substitute its TLC result for implementation coverage.
      claim ??= await writerClaim(root, config, id, lane)
      if (decision.claim !== claim || decision.base !== assessment.base) continue
      const file = writerDraft(root, key, decision)
      const draft = await matchingDraft(file, decision.proposalDigest)
      if (!draft) {
        // Author refuses to replace a draft that is still there. A deleted one
        // can be authored again. An unreadable one is still there.
        if (await read(file).catch(() => true)) finding.draftChanged = true
        continue
      }
      finding.proposal = {
        digest: decision.proposalDigest,
        status: draft.status,
        model: draft.model.status,
        states: draft.model.distinct,
        controls: draft.controls.length,
        implementation: "unverified",
      }
    }
    finding.decision = decision
  }
}

function planningText(lane) {
  return [
    lane?.task,
    lane?.delegationPacket?.objective,
    ...(lane?.delegationPacket?.acceptance || []),
    ...(lane?.lockedFiles || []),
  ].join(" ")
}

export async function preflightPlan(root, config, id, lane, actor, base, head) {
  // An undetected agent still sees the plan. Authoring checks identity again.
  if ((actor && actor !== lane?.owner) || !authoring(lane) || !base) return null
  const p = await policy(root, config)
  if (!p) return null
  const assessment = await assess(root, {
    base,
    head: head || "HEAD",
    local: p.contracts,
    objective: planningText(lane),
  })
  await annotate(root, config, id, lane, assessment)
  const plan = writerPlan(assessment, id)
  if (plan && !actor) plan.identity = "Set BTRAIN_AGENT to the lane owner before recording decisions."
  return plan
}
export async function reviewPacket(root, config, id, lane, fresh = false, limits = {}) {
  const p = await policy(root, config)
  if (!p) return null
  const file = packetFile(root, id)
  const previous = await read(file)
  const assessment =
    lane.reviewBase && lane.reviewHead
      ? await evaluate(root, p, {
          base: lane.reviewBase,
          head: lane.reviewHead,
          objective: planningText(lane),
          fresh,
          ...limits,
        })
      : issue("Missing review commits")
  await annotate(root, config, id, lane, assessment)
  const body = {
    schemaVersion: 1,
    policyDigest: hash(p),
    binding: binding(root, id, lane, p),
    created: Date.now(),
    ...assessment,
  }
  if (hash(await policy(root, config)) !== hash(p)) return { status: "stale" }
  const packet = { ...body, digest: hash(body) }
  await secure(file, true)
  return withFileLock(file + ".lock", async () => {
    const latest = await read(file)
    if (latest?.digest !== previous?.digest) {
      if (latest?.binding === packet.binding) return readPacket(root, config, id, lane)
      return { status: "stale" }
    }
    await write(file, packet)
    return packet
  })
}
async function currentReceipts(root, packet) {
  for (const check of packet.checks || []) {
    for (const [name, phase] of Object.entries(check.phases || {})) {
      if (phase.expires <= Date.now()) return false
      if (!phase.receipt) continue
      if (!/^[a-f0-9]{64}$/.test(check.key) || !/^(model|control[0-9]+|implementation)$/.test(name))
        return false
      const saved = await read(path.join(directory(root), "results", check.key + "-" + name + ".json"))
      if (!saved?.body || saved.digest !== phase.receipt || hash(saved.body) !== phase.receipt) return false
    }
  }
  return true
}
export async function readPacket(root, config, id, lane) {
  const p = await policy(root, config)
  if (!p) return null
  if (["in-progress", "changes-requested"].includes(lane.status)) {
    const finding = classify(planningText(lane))
    const matches = (p.contracts || []).filter((c) => footprint(c, lane.lockedFiles || []).length)
    return {
      status: "preview",
      findings: [finding, ...matches.map((c) => ({ id: c.id, kind: "revalidate" }))],
    }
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
  for (const finding of body.findings || []) {
    if (!finding.proposal) continue
    const draft = writerDraft(root, decisionKey(id, lane, finding.id, body.head), finding.decision)
    if (!(await matchingDraft(draft, finding.proposal.digest))) return { status: "stale" }
  }
  if (!(await currentReceipts(root, body))) return { status: "stale" }
  for (const check of body.checks || []) {
    if (!check.key) continue
    const contract = p.contracts?.find((item) => item.id === check.id)
    if (!contract) return { status: "stale" }
    const inputs = await verify(root, body.head, contract, {
      inspectOnly: true,
      uncertain: check.uncertain,
    }).catch(() => null)
    if (inputs?.key !== check.key) return { status: "stale" }
  }
  if (lane.reviewHead && body.head && lane.reviewHead !== body.head) return { status: "stale" }
  if (lane.headBranch && lane.reviewHead) {
    const currentHead = await revision(root, "refs/heads/" + lane.headBranch).catch(() => "")
    if (currentHead !== lane.reviewHead) return { status: "stale" }
  }
  return current
}
const outcomes = new Set([
  "preview",
  "review",
  "candidate",
  "pass",
  "partial",
  "observed",
  "invalid_input",
  "stale",
  "stale_model",
  "counterexample",
  "insensitive",
  "validation_mismatch",
  "not_applicable",
  "pending",
  "cancelled",
  "output_limit",
  "budget_exhausted",
  "timeout",
  "state_space_exhausted",
  "policy_blocked",
  "tool_unavailable",
  "probe_failed",
  "unverified",
  "not_declared",
  "unknown",
])
const publicStatus = (value) => (outcomes.has(value) ? value : "unverified")
const publicCount = (value) => (/^[0-9,]{1,24}$/.test(String(value)) ? String(value) : "?")
export function summary(packet, id) {
  if (!packet) return ""
  const parts = ["Formal advisory: " + publicStatus(packet.status)]
  if (/^[0-9a-f]{40,64}$/.test(packet.head)) parts.push("head " + packet.head.slice(0, 12))
  const shortDigest = /^[0-9a-f]{64}$/.test(packet.digest) ? packet.digest.slice(0, 16) : "pending"
  if (shortDigest !== "pending") parts.push("evidence " + packet.digest.slice(0, 16))
  for (const c of (packet.checks || []).slice(0, 4)) {
    const phases = c.phases || {}
    parts.push(
      "Contract " +
        (packet.checks.indexOf(c) + 1) +
        ": " +
        publicStatus(c.status) +
        ", TLC " +
        publicStatus(phases.model?.status) +
        " (" +
        publicCount(phases.model?.distinct) +
        " states, depth " +
        publicCount(phases.model?.depth) +
        "), pin " +
        publicStatus(c.pin || "unknown") +
        ", controls " +
        (Object.entries(phases)
          .filter(([name]) => name.startsWith("control"))
          .map(([, phase]) => publicStatus(phase.status))
          .join("/") || "unknown") +
        ", implementation " +
        publicStatus(
          phases.implementation?.status || (c.status === "candidate" ? "not_declared" : "unverified"),
        ) +
        (Object.values(phases).some((x) => x.reused) ? " (reused)" : ""),
    )
  }
  const findings = packet.findings || []
  if (packet.status === "preview") parts.push(planningInstruction(findings, id))
  for (const { proposal } of findings.filter((f) => f.proposal).slice(0, 4)) {
    parts.push(
      "Writer draft " +
        publicStatus(proposal.status) +
        ", TLC " +
        publicStatus(proposal.model) +
        " (" +
        publicCount(proposal.states) +
        " states), controls " +
        publicCount(proposal.controls) +
        ", implementation unverified. Review the proposed rule and its assumptions.",
    )
  }
  const missing = pending(findings)
  if (packet.status === "review" && missing.length)
    parts.push(
      missing.length + " open formal decisions. Check whether a model or an explicit deferral is needed.",
    )
  if (findings.length)
    parts.push(findings.length + " signals: " + findings.slice(0, 3).map(publicFinding).join(" / "))
  if (packet.status !== "preview" && packet.status !== "not_applicable") {
    parts.push(
      "Inspect btrain formal show" +
        (id ? " --lane " + id : "") +
        ". Check bounds and missing observations. Include formal " +
        shortDigest +
        " followed immediately by accept, defer <reason> or request changes in the review summary.",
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
    const match = String(details?.summary || "").match(
      /\bformal ([a-f0-9]{16}) (accept|request changes|defer)\b(.*)/i,
    )
    const acknowledged =
      lane.owner !== lane.reviewer &&
      lane.status === "needs-review" &&
      packet.digest &&
      match?.[1] === packet.digest.slice(0, 16) &&
      (match[2].toLowerCase() !== "defer" || Boolean(match[3].trim()))
    return {
      ...details,
      formal: {
        status: packet.status,
        digest: packet.digest,
        binding: packet.binding,
        acknowledged: Boolean(acknowledged),
        disposition: acknowledged ? match[2].toLowerCase() : "unresolved",
      },
    }
  } catch {
    return { ...details, formal: { status: "unverified" } }
  }
}

async function confirmedMachine(root, sha, source, machine) {
  if (machine !== "@source") return machineDraft(JSON.parse(await blob(root, sha, relative(machine))))
  const section = await ruleSection(root, sha, source)
  const blocks = [...section.matchAll(/^```btrain-machine\n([\s\S]*?)^```$/gm)]
  if (blocks.length !== 1 || section.match(/^```btrain-machine\b/gm)?.length !== 1)
    throw Error("Expected exactly one btrain-machine block in the confirmed section")
  return machineDraft(JSON.parse(blocks[0][1]))
}

export async function runFormal(request) {
  const { root, command, options } = request
  if (
    (["init", "import", "promote", "migrate"].includes(command) && options.apply === true) ||
    ["draft", "decide", "author"].includes(command)
  ) {
    const lock = path.join(directory(root), "author.lock")
    await secure(path.join(directory(root), "policy.json"), true)
    return withFileLock(lock, () => executeFormal(request))
  }
  return executeFormal(request)
}

async function executeFormal({ root, config, command, options, lane, actor }) {
  const dir = directory(root)
  const file = path.join(dir, "policy.json")
  const p =
    command === "migrate" || (command === "init" && options.mode === "off")
      ? null
      : await policy(root, config)
  const enabled = getEffectiveFeatureMap(config).formal
  const mode = p ? "advisory" : "off"
  const head = options.head || lane?.reviewHead || "HEAD"
  const base = options.base || lane?.reviewBase
  const id = options.contract
  if (command === "migrate") {
    if (!enabled && options.rollback !== true) throw Error("Enable the formal feature first")
    return migrate(root, options)
  }
  if (command === "doctor") {
    const hook = path.join(path.dirname(dir), "hooks", "post-commit")
    const postCommit = await fs.lstat(hook).then(
      (st) => st.isFile() && Boolean(st.mode & 0o111),
      () => false,
    )
    return {
      postCommit,
      reviewTriggers: Boolean(p && postCommit),
      adapters: process.platform === "darwin" ? ["isolated-python"] : [],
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
  }
  if (command === "init") {
    if (!["off", "advisory"].includes(options.mode)) throw Error("Choose --mode advisory or off")
    if (options.mode === "advisory" && !enabled) throw Error("Enable the formal feature first")
    const next = { ...(await read(file, {})), schemaVersion: 1, mode: options.mode }
    if (options.apply === true) await write(file, next)
    return { mode: next.mode, applied: options.apply === true, storage: "clone-local" }
  }
  if (!p) return { status: "disabled" }
  if (command === "promote") return promote(root, config, options, lane, actor, p)
  if (command === "import") {
    const candidates = []
    if (options.from === "manifest") {
      const sha = await revision(root, head)
      const declarations = await contracts(root, sha)
      const targets = id ? declarations.filter((c) => c.id === id) : declarations
      if (!targets.length) throw Error("No matching declarations")
      if (targets.length > 1 && options.adapter) throw Error("Bind adapters individually")
      for (const c of targets) candidates.push(await manifestCandidate(root, sha, c, options))
    } else if (options.from === "local-pilot")
      candidates.push(await importPilot(root, options["pilot-runtime"]))
    else throw Error("Use --from local-pilot or manifest")
    const next = [...(p.contracts || [])]
    const results = []
    for (const candidate of candidates) {
      if (!allowedBundle(candidate.bundle)) throw Error("I/O operators are not supported in formal models")
      const previous = next.find((c) => c.id === candidate.id)
      if (previous && hash(previous) !== hash(candidate))
        throw Error("Existing candidate differs. Review manually.")
      if (!previous) next.push(candidate)
      results.push({
        status: "candidate",
        id: candidate.id,
        pilotRuntime: candidate.pilotRuntime,
        probeSha: candidate.adapterHash,
        applied: options.apply === true,
        existing: Boolean(previous),
      })
    }
    if (options.apply === true && next.length !== (p.contracts || []).length)
      await write(file, { ...p, contracts: next })
    return results.length === 1 ? results[0] : { status: "candidate", contracts: results }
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
      objective: planningText(lane),
    })
    await annotate(root, config, options.lane, lane, result)
    return { ...result, contracts: selected.map((c) => c.id) }
  }
  if (command === "check") {
    if (lane?.status === "needs-review" && !options.head && !options.base && !id && !options["probe-sha"])
      return reviewPacket(root, config, options.lane, lane, options.fresh === true, {
        signal: options.signal,
        "budget-ms": options["budget-ms"],
      })
    return evaluate(root, p, {
      base,
      head,
      contract: id,
      fresh: options.fresh === true,
      signal: options.signal,
      deadline: typeof options.deadline === "number" ? options.deadline : undefined,
      "budget-ms": options["budget-ms"],
      "probe-sha": options["probe-sha"],
    })
  }
  if (!["draft", "decide", "author"].includes(command) || !valid(id))
    throw Error("Expected formal command and valid contract identifier")
  if (!actor || actor !== lane?.owner || !authoring(lane))
    throw Error("Only the active lane owner can author a decision")
  const sha = await revision(root, head)
  const key = decisionKey(options.lane, lane, id, sha)
  const decisionFile = path.join(dir, "decisions", key + ".json")
  if (command === "decide") {
    if (!["model", "covered", "defer", "ordinary"].includes(options.action))
      throw Error("Choose model, covered, defer or ordinary")
    if (options.action !== "model" && (!options.reason || !options.revisit))
      throw Error("Supply --reason and --revisit")
    const source =
      options.action === "model" || options.source
        ? { path: relative(options.source), heading: options.heading }
        : undefined
    const pinned = source && (await pin(root, sha, source))
    if (options.machine) {
      if (options.action !== "model") throw Error("A machine requires a model decision")
      await confirmedMachine(root, sha, source, options.machine)
    }
    const decision = {
      machine: options.machine ? relative(options.machine) : undefined,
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
  let decision = await read(decisionFile)
  let supplied
  if (command === "author") {
    if (
      options.repair ||
      options.template ||
      options.machine ||
      !options.base ||
      options.head !== sha ||
      sha !== (await revision(root, "HEAD")) ||
      options.input?.schemaVersion !== 2
    )
      throw Error("Use the final commit and the guarded machine from the current writer plan")
    const plan = await preflightPlan(root, config, options.lane, lane, actor, options.base, sha)
    if (!plan?.findings.some((f) => f.id === id && f.next === "author"))
      throw Error("No pending writer task for this finding (already staged or stale)")
    const source = { path: relative(options.source), heading: options.heading }
    const pinned = await pin(root, sha, source)
    const claim = await writerClaim(root, config, options.lane, lane)
    supplied = machineDraft(options.input)
    decision = { action: "model", source, pinned, id, sha, actor, base: plan.base, claim }
  }
  if (decision?.action !== "model") throw Error("Confirm the rule with formal decide --action model first")
  const brief = {
    decision,
    writer: "From the confirmed section, describe actors, finite variables, initial values, guarded actions and forbidden outcomes. For each safety rule give a faulty update and an implementation observation. Resolve ambiguities before generation. See docs/formal-advisory.md for schemaVersion 2. Commit the machine JSON under normal locks, then confirm with --machine <path> or --machine @source for an embedded btrain-machine block.",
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
  const original = writerDraft(root, key, decision)
  const prior = await read(original)
  if (prior && supplied) {
    const resumed = await resumeDraft(original, prior, decisionFile, decision, supplied)
    if (resumed) return resumed
  }
  if (prior && !options.repair)
    throw Error("Draft already staged. Preserve and review existing edits. Record a replacement with formal decide.")
  let draft = original
  let previous
  if (options.repair) {
    if (!prior || !["1", "2"].includes(String(options.repair)) || !String(options.reason || "").trim())
      throw Error("Repair requires an existing draft, --repair 1 or 2 and --reason")
    const previousFile = options.repair === "2" ? original + ".1" : original
    const before = await read(previousFile)
    if (!before || before.status === "candidate") throw Error("No failed or pending draft to repair")
    if (before.bundle) {
      for (const [ext, content] of [
        ["tla", before.bundle.model],
        ["cfg", before.bundle.cfg],
      ]) {
        const file = previousFile + "." + ext
        await secure(file)
        if ((await fs.readFile(file, "utf8")) !== content)
          throw Error("Preserve manual changes before repair")
      }
    }
    draft = original + "." + options.repair
    if (await read(draft)) throw Error("Repair already staged")
    previous = { digest: hash(before), reason: options.reason, file: previousFile }
  }
  if (decision.pinned !== (await pin(root, sha, decision.source))) throw Error("Stale rule")
  if (options.template && options.template !== "lease") throw Error("Unsupported template")
  if (!supplied && !decision.machine && options.template !== "lease") {
    if (previous) throw Error("Supply a machine or template for repair")
    await write(draft, brief)
    return { status: "writer_pending", draft, brief }
  }
  const bundle = supplied ?? (decision.machine
    ? await confirmedMachine(root, sha, decision.source, decision.machine)
    : leaseDraft())
  const { source, pinned } = decision
  bundle.model = bundle.model.replace(
    "EXTENDS",
    () =>
      "\\* Pinned to: " +
      source.path +
      " \u00a7 " +
      source.heading +
      "\n\\* Pinned-hash: " +
      pinned +
      "\nEXTENDS",
  )
  const deadline = Date.now() + 90000
  const check = (input) => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { status: "budget_exhausted" }
    return tlc(input, Math.min(45000, remaining))
  }
  const model = await check(bundle)
  const controls = []
  for (const {
    replace: [before, after],
  } of bundle.controls)
    controls.push(await check({ ...bundle, model: bundle.model.replace(before, () => after) }))
  const control = controls[0]
  const sensitive =
    model.status === "pass" &&
    Number(model.distinct.replaceAll(",", "")) === (bundle.expectedStates ?? 4) &&
    controls.every(
      (result, i) =>
        result.status === "counterexample" &&
        result.invariant === bundle.controls[i].invariant &&
        result.witness?.length,
    )
  const status = sensitive ? "candidate" : "review"
  await secure(draft, true)
  for (const [ext, content] of [
    ["tla", bundle.model],
    ["cfg", bundle.cfg],
  ]) {
    const target = draft + "." + ext
    await secure(target)
    try {
      await fs.writeFile(target, content, { flag: "wx", mode: 0o600 })
    } catch (error) {
      if (error.code !== "EEXIST" || (await fs.readFile(target, "utf8")) !== content) throw error
    }
  }
  const artifact = { brief, bundle, model, control, controls, status, previous }
  await write(draft, artifact)
  if (supplied) await write(decisionFile, { ...decision, proposalDigest: hash(artifact) })
  return { status, draft, previous, model: model.status, control: control.invariant || control.status }
}

async function manifestCandidate(root, sha, c, options) {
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
  const candidate = {
    ...c,
    candidate: true,
    declaration: hash(c),
    source: [{ ...c.source[0], pinned }],
    bundle: { model, cfg, name, controls },
  }
  if (options.adapter === "local") candidate.adapterHash = (await adapterPath(root, c.id)).adapterHash
  if (options.apply === true && options.head !== sha)
    throw Error("Review the model and specify its full commit SHA with --head before staging")
  if (
    c.executableModel ||
    !controls.length ||
    controls.some(
      (control) =>
        !control.replace[0] ||
        !cfg.split(/\s+/).includes(control.invariant) ||
        model.split(control.replace[0]).length !== 2,
    )
  )
    throw Error("Unsupported executable model or invalid control")
  if ((await pin(root, sha, c.source[0])) !== pinned) throw Error("Stale model pin")
  return candidate
}

async function promote(root, config, options, lane, actor, p) {
  const dir = directory(root)
  const id = options.contract
  if (
    !options.lane ||
    !valid(id) ||
    !lane?.reviewHead ||
    lane.status !== "ready-for-pr" ||
    lane.owner !== actor ||
    lane.owner === lane.reviewer ||
    options.head !== lane.reviewHead
  )
    throw Error("Promotion requires the owner and the peer-reviewed revision")
  const events = await readWorkflowEvents(root, config, options.lane)
  const approval = events.findLast((event) =>
    ["claim", "update", "request-changes", "resolve"].includes(event.type),
  )
  const packet = await read(packetFile(root, options.lane))
  const candidate = p.contracts?.find((c) => c.id === id)
  const decision = approval?.details?.formal
  if (
    !packet ||
    !candidate ||
    !candidate.declaration ||
    approval?.type !== "resolve" ||
    approval.actor !== lane.reviewer ||
    !approval.details?.localReviewApproved ||
    decision?.disposition !== "accept" ||
    decision.digest !== packet.digest ||
    options.digest !== packet.digest ||
    packet.head !== lane.reviewHead ||
    packet.binding !== decision.binding ||
    packet.policyDigest !== hash(p)
  )
    throw Error("A matching independent formal acceptance is required")
  const { digest, ...body } = packet
  const checks = packet.checks.filter((check) => check.id === id)
  const now = Date.now()
  if (
    hash(body) !== digest ||
    checks.length !== 1 ||
    checks[0].status !== "candidate" ||
    checks[0].phases.implementation?.status !== "observed" ||
    Object.values(checks[0].phases).some((phase) => !(phase.expires > now)) ||
    packet.findings.some((f) => f.kind === "unknown") ||
    (await revision(root, lane.headBranch ? "refs/heads/" + lane.headBranch : "HEAD")) !== packet.head
  )
    throw Error("Stale or incomplete evidence")
  const current = await manifestCandidate(
    root,
    packet.head,
    (await contracts(root, packet.head)).find((c) => c.id === id),
    { adapter: "local" },
  )
  const inspected = await verify(root, packet.head, candidate, { inspectOnly: true })
  if (inspected.key !== checks[0].key || !(await currentReceipts(root, packet))) throw Error("Stale evidence")
  if (hash(current) !== hash(candidate)) throw Error("Candidate changed after review")
  const record = {
    schemaVersion: 1,
    id,
    head: packet.head,
    digest,
    contract: hash(candidate),
    reviewer: lane.reviewer,
  }
  const target = path.join(dir, "accepted", hash([id, packet.head]) + ".json")
  const previous = await read(target)
  if (previous && hash(previous) !== hash(record)) throw Error("Conflicting acceptance for this revision")
  if (options.apply === true && !previous) await write(target, record)
  return { ...record, applied: options.apply === true }
}
