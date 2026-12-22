import "./helpers/session-env.mjs"
import { it } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { classify, assess, footprint } from "../src/brain_train/formal/discovery.mjs"
import { runFormal, reviewPacket, readPacket } from "../src/brain_train/formal/index.mjs"
import { verdict, leaseDraft, jar, jarHash } from "../src/brain_train/formal/model.mjs"
import { hash } from "../src/brain_train/formal/storage.mjs"

it("rejects IO operators in models, configuration and mutations before execution", async () => {
  const { allowedBundle } = await import("../src/brain_train/formal/model.mjs")
  const bundle = leaseDraft()
  assert.ok(allowedBundle(bundle))
  assert.equal(allowedBundle({ ...bundle, model: bundle.model + "\nEXTENDS Json" }), false)
  assert.equal(allowedBundle({ ...bundle, cfg: "JsonSerialize" }), false)
  assert.equal(allowedBundle({ ...bundle, controls: [{ replace: ["x", "JsonDeserialize"] }] }), false)
})

it("leaves pointer checkouts silent without regular private storage", async (t) => {
  const { root, config } = await fixture(t)
  await fs.rename(path.join(root, ".git"), path.join(root, "git-data"))
  await fs.writeFile(path.join(root, ".git"), "gitdir: git-data\n")
  assert.equal(await readPacket(root, config, "a", { status: "needs-review" }), null)
})

it("reports adapter failures separately from model limits", async () => {
  const { probeStatus } = await import("../src/brain_train/formal/verify.mjs")
  assert.equal(probeStatus({ killed: true }), "timeout")
  assert.equal(probeStatus({ code: 1 }), "probe_failed")
  assert.equal(probeStatus({ code: 78 }), "policy_blocked")
  assert.equal(probeStatus({ code: "ENOENT" }), "tool_unavailable")
})

// Frozen before implementing the scanner. First half must surface.
// Includes misleading keywords and an unclassified discovery case.
const risky = [
  "worker renews a lease after a retry",
  "two workers acknowledge a job",
  "approve a stale revision",
  "recover interrupted publication",
  "consume a single-use token",
  "cancel a pending delivery",
  "duplicate payment on retry",
  "concurrent ledger updates",
  "revoke permissions during a write",
  "resume a crashed ingest",
  "session expires before commit",
  "owner changes during review",
]
const ordinary = [
  "style a heading",
  "rename CSS classes",
  "fix typo",
  "format release notes",
  "update worker icon",
  "display retry label",
  "sort a list",
  "normalize a string",
  "add a color token",
  "explain concurrent usage",
  "translate button text",
  "adjust layout",
]
it("classifies the frozen controls without a provider", () => {
  for (const s of risky) assert.equal(classify(s).kind, "candidate", s)
  for (const s of ordinary) assert.equal(classify(s).kind, "ordinary", s)
})
it("reports real negative controls separately from tool and implementation gaps", () => {
  assert.equal(verdict("Error: Invariant LeaseSafety is violated.", 1).status, "counterexample")
  assert.notEqual(verdict("Finished in 1s", 0).status, "pass")
  assert.equal(verdict("OutOfMemoryError", 1).status, "state_space_exhausted")
  assert.match(leaseDraft().model, /LeaseSafety/)
})

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-027-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
  git("init", "-q")
  const commit = async (file, body) => {
    await fs.writeFile(path.join(root, file), body)
    git("add", "-A")
    git("-c", "user.name=Demo", "-c", "user.email=t@example.invalid", "commit", "-qm", "fixture")
    return git("rev-parse", "HEAD")
  }
  const base = await commit("rules.md", "# Ownership\nOnly current workers can acknowledge a lease.")
  const config = { features: { formal: true } }
  const cli = (command, options = {}) => runFormal({ root, config, command, options })
  return { root, git, commit, base, config, cli }
}
it("keeps activation explicit, isolates evidence and notices new paths and removed obligations", async (t) => {
  const { root, commit, base, config, cli } = await fixture(t)
  assert.equal((await cli("doctor")).mode, "off")
  await cli("init", { mode: "advisory" })
  assert.equal((await cli("doctor")).mode, "off")
  await cli("init", { mode: "advisory", apply: true })
  assert.equal((await cli("doctor")).mode, "advisory")
  const head = await commit("worker.js", "function retryLeaseWrite() {}")
  const result = await assess(root, { base, head })
  assert.ok(result.findings.some((x) => x.kind === "candidate"))
  assert.equal((await assess(root, { base: "bad-ref", head })).findings[0].kind, "unknown")
  const lane = { status: "needs-review", reviewHead: head, reviewBase: base, lastUpdated: "now" }
  const packet = await reviewPacket(root, config, "a", lane)
  assert.equal((await readPacket(root, config, "a", lane)).digest, packet.digest)
  assert.equal((await readPacket(root, config, "a", { ...lane, lastUpdated: "new" })).status, "stale")
  assert.equal(await readPacket(root, { features: { formal: false } }, "a", lane), null)
  await cli("init", { mode: "off", apply: true })
  assert.equal(await readPacket(root, config, "a", lane), null)
})
it("selects both sides of renames, shared dependencies and fallback directories", () => {
  const c = {
    source: [{ path: "spec.md" }],
    runtime: ["old"],
    dependencies: ["lock"],
    fallback: ["lib/"],
    model: "m",
    config: "c",
  }
  for (const file of ["old", "lock", "lib/new", "c", "m", "spec.md"]) assert.ok(footprint(c, [file]).length)
  assert.deepEqual(footprint(c, ["other"]), [])
})

it("presents one packet to a dispatched or manual reviewer and keeps scoped sessions read-only", async (t) => {
  const { root, commit, base } = await fixture(t)
  const cli = path.resolve("src/brain_train/cli.mjs")
  const env = {
    ...process.env,
    BRAIN_TRAIN_HOME: path.join(root, "home"),
    BTRAIN_AGENT: "owner",
    BTRAIN_NO_REVIEW_DISPATCH: "1",
  }
  const run = (args, extra = {}) =>
    execFileSync(process.execPath, [cli, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...env, ...extra },
      stdio: "pipe",
    })
  run(["init", root, "--tracked", "--core-only", "--yes", "--no-hooks", "--agents", "owner,claude"])
  run(["formal", "init", "--mode", "advisory", "--apply"])
  assert.match(
    run([
      "handoff",
      "claim",
      "--lane",
      "a",
      "--task",
      "worker retries a lease",
      "--owner",
      "owner",
      "--reviewer",
      "claude",
      "--files",
      "worker.js",
    ]),
    /Formal advisory: preview/,
  )
  const writer = { BTRAIN_LANE: "a", BTRAIN_LANE_LOCKED: "1", BTRAIN_REPO: root }
  const decide = [
    "formal",
    "decide",
    "--lane",
    "a",
    "--contract",
    "Lease",
    "--source",
    "rules.md",
    "--heading",
    "Ownership",
    "--action",
    "model",
  ]
  assert.throws(() => run(decide, { ...writer, BTRAIN_PEER_REVIEW: "1" }))
  assert.throws(() => run(["formal", "import", "--from", "local-pilot", "--lane", "a"], writer))
  assert.equal(JSON.parse(run(decide, writer)).action, "model")
  assert.equal(
    JSON.parse(run(["formal", "draft", "--lane", "a", "--contract", "Lease"], writer)).status,
    "writer_pending",
  )
  const head = await commit("worker.js", "function retryLeaseWrite() {}")
  const finalDecision = [...decide, "--head", head]
  finalDecision[5] = "objective"
  assert.equal(JSON.parse(run(finalDecision, writer)).sha, head)
  run([
    "handoff",
    "update",
    "--lane",
    "a",
    "--status",
    "needs-review",
    "--no-dispatch",
    "--base",
    base,
    "--head",
    head,
    "--preflight",
    "Read the release contract",
    "--changed",
    "worker.js guard",
    "--verification",
    "node --test",
    "--gap",
    "No production run",
    "--why",
    "Verify ownership",
    "--review-ask",
    "Check the worker guard",
  ])
  const packet = JSON.parse(run(["formal", "show", "--lane", "a", "--json"]))
  assert.equal(packet.head, head)
  assert.equal(packet.findings.find((f) => f.id === "objective").decision.sha, head)
  assert.match(run(["handoff", "--lane", "a"]), new RegExp(packet.digest.slice(0, 16)))
  const scoped = { BTRAIN_LANE: "a", BTRAIN_LANE_LOCKED: "1", BTRAIN_REPO: root, BTRAIN_PEER_REVIEW: "1" }
  assert.throws(() => run(["formal", "init", "--mode", "off", "--apply"], scoped))
  assert.throws(() => run(["formal", "show", "--lane", "b"], scoped))
  const other = await fixture(t)
  assert.throws(
    () => run(["formal", "show", "--lane", "a", "--repo", other.root], scoped),
    /refusing --repo|repository scope/,
  )
  assert.equal(JSON.parse(run(["formal", "show", "--lane", "a", "--json"], scoped)).digest, packet.digest)
})
it("requires owner intent before drafting and preserves the staged artifact", async (t) => {
  const { root, config } = await fixture(t)
  const lane = { owner: "owner", status: "in-progress", task: "lease" }
  const cmd = (command, opts = {}, actor = "owner") =>
    runFormal({ root, config, lane, actor, command, options: { lane: "a", contract: "Lease", ...opts } })
  await cmd("init", { mode: "advisory", apply: true })
  await assert.rejects(cmd("draft"), /Confirm/)
  const source = { action: "model", source: "rules.md", heading: "Ownership" }
  await assert.rejects(cmd("decide", source, "reader"), /owner/)
  await cmd("decide", source)
  assert.equal((await cmd("draft")).status, "writer_pending")
  await assert.rejects(cmd("draft"), /staged/)
})
it("never executes a bundle supplied by a patch, and detects deleted mappings", async (t) => {
  const { root, commit, git } = await fixture(t)
  await fs.mkdir(path.join(root, "specs/tla"), { recursive: true })
  const file = "specs/tla/contracts.json"
  const c = {
    id: "Demo",
    runtime: ["worker.js"],
    source: [{ path: "rules.md", heading: "Ownership" }],
    model: "m.tla",
    config: "m.cfg",
    obligations: [{}],
  }
  const base = await commit(file, JSON.stringify({ schemaVersion: 1, contracts: [c] }))
  git("rm", "-q", file)
  const head = await commit("unrelated.txt", "ordinary")
  assert.equal((await assess(root, { base, head })).selected[0].id, "Demo")
  await fs.mkdir(path.join(root, "specs/tla"), { recursive: true })
  const bad = await commit(file, JSON.stringify({ schemaVersion: 1, contracts: [{ ...c, bundle: {} }] }))
  assert.equal((await assess(root, { base, head: bad })).findings[0].kind, "unknown")
})

it("distinguishes positive observations, a stale write and incomplete implementation coverage", async () => {
  const { observations } = await import("../src/brain_train/formal/verify.mjs")
  const contract = {
    obligations: [
      {
        rule: "FR7",
        examples: [
          { case: "current", kind: "positive", expected: 1 },
          { case: "stale", kind: "negative", expected: 0 },
        ],
      },
    ],
  }
  const check = (rows) => observations(contract, JSON.stringify({ schemaVersion: 1, observations: rows }))
  const current = { rule: "FR7", case: "current", actual: 1 }
  assert.equal(check([current]).status, "partial")
  assert.equal(
    check([
      { ...current, actual: "1" },
      { rule: "FR7", case: "stale", actual: 0 },
    ]).status,
    "validation_mismatch",
  )
  assert.equal(check([{ ...current, actual: 0 }]).status, "validation_mismatch")
  assert.equal(check([current, { rule: "FR7", case: "stale", actual: 1 }]).status, "validation_mismatch")
  assert.equal(check([current, { rule: "FR7", case: "stale", actual: 0 }]).status, "observed")
  assert.equal(observations(contract, "not json").status, "invalid_input")
})

it(
  "stages a lease, detects a real mutant and keeps TLC green for an implementation-only fault",
  {
    skip: await fs.readFile(jar()).then(
      (bytes) => hash(bytes) !== jarHash,
      () => true,
    ),
  },
  async (t) => {
    const { root, config, base, commit, cli } = await fixture(t)
    const lane = { owner: "owner", status: "in-progress", task: "lease" }
    const cmd = (command, opts = {}) =>
      runFormal({
        root,
        config,
        lane,
        actor: "owner",
        command,
        options: { lane: "a", contract: "Lease", ...opts },
      })
    await cli("init", { mode: "advisory", apply: true })
    await cmd("decide", { action: "model", source: "rules.md", heading: "Ownership" })
    const draft = await cmd("draft", { template: "lease" })
    assert.equal(draft.control, "LeaseSafety")
    const { bundle } = JSON.parse(await fs.readFile(draft.draft, "utf8"))
    const dir = path.join(root, "specs/tla")
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, "Lease.tla"), bundle.model)
    await fs.writeFile(path.join(dir, "Lease.cfg"), bundle.cfg)
    const spec = {
      id: "Lease",
      runtime: ["worker.py"],
      dependencies: ["helper.py"],
      fallback: ["lib/"],
      source: [{ path: "rules.md", heading: "Ownership" }],
      model: "specs/tla/Lease.tla",
      config: "specs/tla/Lease.cfg",
      obligations: [
        {
          invariant: "LeaseSafety",
          mutation: bundle.controls[0].replace,
          rule: "FR7",
          examples: [
            { case: "current", kind: "positive", expected: 1 },
            { case: "stale", kind: "negative", expected: 0 },
          ],
        },
      ],
    }
    await fs.writeFile(
      path.join(dir, "contracts.json"),
      JSON.stringify({ schemaVersion: 1, contracts: [spec] }),
    )
    const adapters = path.join(root, ".git/btrain-native-formal/adapters")
    await fs.mkdir(adapters)
    await fs.writeFile(
      path.join(adapters, "Lease.py"),
      [
        "import json",
        "from worker import ack",
        "print(json.dumps(dict(schemaVersion=1, observations=[dict(rule='FR7',case='current',actual=ack(2)),dict(rule='FR7',case='stale',actual=ack(1))])))",
      ].join("\n"),
    )
    await fs.writeFile(path.join(root, "helper.py"), "current = 2")
    const head = await commit("worker.py", "from helper import current\ndef ack(w): return int(w==current)")
    const { verify } = await import("../src/brain_train/formal/verify.mjs")
    const modelOnly = await verify(root, head, {
      ...spec,
      bundle,
      source: [{ ...spec.source[0], pinned: bundle.model.match(/Pinned-hash: (\w+)/)[1] }],
    })
    assert.equal(modelOnly.phases.model.status, "pass")
    assert.equal(modelOnly.phases.control0.status, "pass")
    assert.equal(modelOnly.status, "candidate")
    const { directory, read } = await import("../src/brain_train/formal/storage.mjs")
    const receipt = await read(path.join(directory(root), "results", modelOnly.key + "-model.json"))
    const { inputs } = receipt.body
    assert.equal(hash(inputs), modelOnly.key)
    for (const field of Object.keys(inputs)) {
      const altered = { ...inputs, [field]: "changed-" + field }
      assert.notEqual(hash(altered), modelOnly.key, field)
      assert.notEqual(hash({ ...receipt.body, inputs: altered }), receipt.digest, field)
    }
    assert.equal(modelOnly.phases.implementation, undefined)
    if (process.platform !== "darwin") return
    const staged = await cmd("import", { head, from: "manifest", adapter: "local", apply: true })
    const run = async (rev) =>
      (await cmd("check", { head: rev, base, "probe-sha": staged.probeSha })).checks[0]
    const ok = await run(head)
    assert.equal(ok.phases.model.status, "pass")
    assert.equal(ok.phases.implementation.status, "observed")
    const repeated = await run(head)
    assert.ok(repeated.phases.model.reused)
    const { recordDisposition } = await import("../src/brain_train/formal/index.mjs")
    const { appendWorkflowEvent } = await import("../src/brain_train/core.mjs")
    const review = { ...lane, reviewer: "peer", status: "needs-review", reviewHead: head, reviewBase: base }
    const packet = await reviewPacket(root, config, "a", review)
    const promote = (digest, apply = false) =>
      runFormal({
        root,
        config,
        command: "promote",
        actor: "owner",
        lane: { ...review, status: "ready-for-pr" },
        options: { head, lane: "a", contract: "Lease", digest, apply },
      })
    await assert.rejects(promote(packet.digest), /independent/)
    const rejected = await recordDisposition(root, config, "a", review, {
      localReviewApproved: true,
      summary: "formal " + packet.digest.slice(0, 16) + " request changes",
    })
    await appendWorkflowEvent(root, config, { laneId: "a", type: "resolve", actor: "peer", details: rejected })
    await assert.rejects(promote(packet.digest, true), /independent/)
    const details = await recordDisposition(root, config, "a", review, {
      localReviewApproved: true,
      summary: "formal " + packet.digest.slice(0, 16) + " accept",
    })
    await appendWorkflowEvent(root, config, { laneId: "a", type: "resolve", actor: "peer", details })
    await assert.rejects(promote("wrong"), /independent/)
    assert.equal((await promote(packet.digest)).applied, false)
    const approvals = await Promise.all([promote(packet.digest, true), promote(packet.digest, true)])
    assert.equal(approvals[0].applied, true)
    assert.deepEqual(approvals[0], approvals[1])
    await fs.mkdir(path.join(root, "lib"))
    const changed = await commit("lib/new.py", "pass")
    await assert.rejects(promote(packet.digest, true), /Stale/)
    const recheck = (await cmd("check", { head: changed })).checks[0]
    assert.notEqual(recheck.key, ok.key)
    assert.equal(recheck.phases.implementation.status, "unverified")
    const broken = await run(await commit("worker.py", "def ack(w): return 1"))
    assert.equal(broken.phases.model.status, "pass")
    assert.equal(broken.status, "validation_mismatch")
    assert.equal((await cmd("check", { head: "HEAD" })).checks[0].status, "validation_mismatch")
  },
)
it(
  "measures ordinary assessment with a warm history",
  { skip: !process.env.BTRAIN_FORMAL_BENCH },
  async (t) => {
    const { root, base, commit } = await fixture(t)
    const head = await commit("CHANGELOG.md", "style correction")
    const times = []
    for (let i = 0; i < 101; i++) {
      const start = performance.now()
      assert.equal((await assess(root, { base, head })).findings.length, 0)
      times.push(performance.now() - start)
    }
    const cold = times.shift()
    const p95 = times.sort((a, b) => a - b)[94]
    console.log({ cold, p95 })
    assert.ok(p95 < 2000)
  },
)

it("scores the frozen scenario set without calling a provider", async () => {
  const cases = JSON.parse(await fs.readFile(new URL("formal/assessment-cases.json", import.meta.url)))
  const recommended = (text) => classify(text).kind === "candidate"
  const misses = cases.risk.filter((text) => !recommended(text))
  const extras = cases.ordinary.filter(recommended)
  assert.deepEqual(misses, [])
  assert.ok(cases.risk.length / (cases.risk.length + extras.length) >= 0.8)
})

it("selects a mapped module for a new caller even without risk words", async (t) => {
  const { root, commit } = await fixture(t)
  const base = await commit("store.js", "export function save() {}")
  const head = await commit("entry.js", "import {save} from './store.js'")
  const local = [{ id: "Delivery", source: [], runtime: ["store.js"] }]
  assert.equal((await assess(root, { base, head, local })).selected[0]?.id, "Delivery")
})

it("keeps simultaneous failures and private fields out of reviewer text", async () => {
  const { summary } = await import("../src/brain_train/formal/index.mjs")
  const rendered = summary(
    {
      status: "review",
      findings: [{ kind: "unknown", reason: "PRIVATE_MARKER" }],
      checks: [
        {
          id: "Lease",
          status: "tool_unavailable",
          phases: { implementation: { status: "validation_mismatch", trace: "PRIVATE_MARKER" } },
        },
      ],
    },
    "a",
  )
  assert.doesNotMatch(rendered, /PRIVATE_MARKER/)
  assert.match(rendered, /validation_mismatch/)
  assert.match(rendered, /tool_unavailable/)
})

const machine = {
  schemaVersion: 1,
  actors: ["client"],
  states: ["unused", "used", "twice"],
  initial: "unused",
  actions: [
    { id: "consume", actor: "client", from: "unused", to: "used" },
    { id: "retry", actor: "client", from: "used", to: "used" },
  ],
  rules: [
    { id: "Once", action: "retry", forbidden: "twice", observation: "second update affects zero rows" },
  ],
  assumptions: ["Atomic update"],
  bounds: "One token and two attempts suffice for replay",
  exclusions: ["expiry"],
}
it("requires reachable examples, rejects conflicting inputs and stages a pinned safety machine", async (t) => {
  const { machineDraft } = await import("../src/brain_train/formal/machine.mjs")
  assert.throws(() => machineDraft({ ...machine, conflicts: ["rule"] }))
  assert.throws(() => machineDraft({ ...machine, actions: machine.actions.slice(1) }))
  const { root, config, commit, cli } = await fixture(t)
  await cli("init", { mode: "advisory", apply: true })
  const head = await commit("machine.json", JSON.stringify(machine))
  const request = {
    root,
    config,
    actor: "owner",
    lane: { owner: "owner", status: "in-progress", task: "single use" },
  }
  const options = { lane: "a", head, contract: "Once" }
  await runFormal({
    ...request,
    command: "decide",
    options: {
      ...options,
      source: "rules.md",
      heading: "Ownership",
      action: "model",
      machine: "machine.json",
    },
  })
  const result = await runFormal({ ...request, command: "draft", options })
  const staged = JSON.parse(await fs.readFile(result.draft, "utf8"))
  assert.equal(staged.bundle.adapter[0].rule, "Once")
  if (staged.model.status === "tool_unavailable" || staged.model.status === "policy_blocked") return
  assert.equal(result.status, "candidate", JSON.stringify(staged.controls))
  assert.equal(result.control, "Safety0")
})

it("imports multiple reviewed models atomically and keeps separate clones disabled", async (t) => {
  const { root, config, commit, cli, git } = await fixture(t)
  const { pin } = await import("../src/brain_train/formal/model.mjs")
  const source = { path: "rules.md", heading: "Ownership" }
  const pinned = await pin(root, git("rev-parse", "HEAD"), source)
  const bundle = leaseDraft()
  await fs.mkdir(path.join(root, "specs/tla"), { recursive: true })
  await fs.writeFile(
    path.join(root, "Lease.tla"),
    bundle.model.replace("EXTENDS", "\\* Pinned-hash: " + pinned + "\nEXTENDS"),
  )
  await fs.writeFile(path.join(root, "Lease.cfg"), bundle.cfg)
  const declarations = ["Alpha", "Beta"].map((id) => ({
    id,
    runtime: ["rules.md"],
    source: [source],
    model: "Lease.tla",
    config: "Lease.cfg",
    obligations: [{ rule: "Own", invariant: "LeaseSafety", mutation: bundle.controls[0].replace }],
  }))
  const manifest = (contracts) =>
    commit("specs/tla/contracts.json", JSON.stringify({ schemaVersion: 1, contracts }))
  await cli("init", { mode: "advisory", apply: true })
  const bad = await manifest([declarations[0], { ...declarations[1], executableModel: "override.py" }])
  await assert.rejects(cli("import", { from: "manifest", head: bad, apply: true }))
  assert.deepEqual((await cli("doctor")).contracts, [])
  const head = await manifest(declarations)
  const options = { from: "manifest", head }
  assert.equal((await cli("import", options)).contracts.length, 2)
  assert.deepEqual((await cli("doctor")).contracts, [])
  await cli("import", { ...options, apply: true })
  assert.deepEqual((await cli("doctor")).contracts, ["Alpha", "Beta"])
  const other = await fixture(t)
  const clone = path.join(other.root, "copy")
  git("clone", "-q", root, clone)
  assert.equal((await runFormal({ root: clone, config, command: "doctor", options: {} })).mode, "off")
  const link = path.join(other.root, "linked")
  git("worktree", "add", "-q", "--detach", link, head)
  assert.deepEqual((await runFormal({ root: link, config, command: "doctor", options: {} })).contracts, [
    "Alpha",
    "Beta",
  ])
  const aborted = await cli("check", { head, contract: "Alpha", signal: AbortSignal.abort() })
  assert.equal(aborted.checks[0].status, "cancelled")
  assert.equal(
    (await cli("check", { head, contract: "Beta", deadline: 1 })).checks[0].status,
    "budget_exhausted",
  )
  await cli("init", { mode: "off", apply: true })
  assert.equal((await cli("check", { head })).status, "disabled")
})

it("records a current reasoned decision and rejects stale or incomplete acknowledgements", async (t) => {
  const { root, config, base, commit, cli } = await fixture(t)
  await cli("init", { mode: "advisory", apply: true })
  const lane = {
    reviewBase: base,
    reviewHead: await commit("worker.js", "retryLease()"),
    status: "needs-review",
    owner: "a",
    reviewer: "b",
  }
  const { recordDisposition } = await import("../src/brain_train/formal/index.mjs")
  const packet = await reviewPacket(root, config, "a", lane)
  const decide = async (text, state = lane) =>
    (
      await recordDisposition(root, config, "a", state, {
        summary: "formal " + packet.digest.slice(0, 16) + " " + text,
      })
    ).formal
  assert.equal((await decide("defer")).acknowledged, false)
  assert.equal((await decide("defer pending isolation")).disposition, "defer")
  assert.equal((await decide("accept", { ...lane, reviewHead: base })).acknowledged, false)
  assert.equal((await decide("accept", { ...lane, reviewer: "c" })).acknowledged, false)
})

it(
  "resumes after terminating a checker during the third phase",
  {
    skip: await fs.readFile(jar()).then(
      (bytes) => hash(bytes) !== jarHash,
      () => true,
    ),
  },
  async (t) => {
    const { root, base } = await fixture(t)
    const { spawn } = await import("node:child_process")
    const { setTimeout: delay } = await import("node:timers/promises")
    const { verify } = await import("../src/brain_train/formal/verify.mjs")
    const { pin } = await import("../src/brain_train/formal/model.mjs")
    const source = { path: "rules.md", heading: "Ownership" }
    const bundle = leaseDraft()
    bundle.controls.push({ ...bundle.controls[0], replace: ["/\\ i = owner", "/\\ i <= owner"] })
    const c = {
      id: "Lease",
      source: [{ ...source, pinned: await pin(root, base, source) }],
      runtime: ["rules.md"],
      bundle,
    }
    const url = new URL("../src/brain_train/formal/verify.mjs", import.meta.url)
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import {verify} from " + JSON.stringify(url.href) + "; await verify(...JSON.parse(process.argv[1]))",
        JSON.stringify([root, base, c]),
      ],
      { stdio: "inherit" },
    )
    const exit = new Promise((resolve) => child.on("exit", resolve))
    t.after(() => child.kill("SIGKILL"))
    const dir = path.join(root, ".git/btrain-native-formal")
    const until = Date.now() + 30000
    let killed = false
    while (Date.now() < until && child.exitCode === null) {
      await delay(15)
      const files = await fs.readdir(path.join(dir, "results")).catch(() => [])
      if (files.length !== 2) continue
      const lock = (await fs.readdir(dir)).find((name) => name.endsWith(".lock"))
      if (!lock) continue
      const owner = await fs
        .readFile(path.join(dir, lock), "utf8")
        .then(JSON.parse)
        .catch(() => null)
      if (!Number.isInteger(owner?.worker)) continue
      // Freeze the parent so the third receipt cannot race the observer.
      assert.ok(child.kill("SIGSTOP"))
      assert.equal((await verify(root, base, c)).status, "pending")
      killed = child.kill("SIGKILL")
      break
    }
    assert.ok(killed)
    await exit
    let result
    do {
      await delay(150)
      result = await verify(root, base, c)
    } while (result.status === "pending" && Date.now() < until)
    assert.equal(result.status, "candidate")
    assert.ok(result.phases.model.reused)
    assert.ok(result.phases.control0.reused)
    assert.equal(result.phases.control1.reused, undefined)
  },
)

it(
  "challenges four synthetic pilot rules and detects missing and incorrect observations",
  {
    skip: await fs.readFile(jar()).then(
      (bytes) => hash(bytes) !== jarHash,
      () => true,
    ),
  },
  async () => {
    const { machineDraft } = await import("../src/brain_train/formal/machine.mjs")
    const { tlc } = await import("../src/brain_train/formal/model.mjs")
    const { observations } = await import("../src/brain_train/formal/verify.mjs")
    const probes = {
      ResetOnce(fault) {
        const token = { used: false, expires: 10 }
        function consume(now) {
          if (now >= token.expires || (token.used && !fault)) return false
          token.used = true
          return true
        }
        return [consume(1), consume(2)]
      },
      RunRecovery(fault) {
        let run = { id: 1, active: true }
        function close(id) {
          if (!fault && id !== run.id) return false
          run.active = false
          return true
        }
        const first = close(1)
        run = { id: 2, active: true }
        return [first, close(1)]
      },
      IngestLedger(fault) {
        const receipts = []
        function ingest(text, ledger) {
          const digest = hash(text)
          if (ledger.includes(digest)) return false
          ledger.push(digest)
          return true
        }
        const first = ingest("record", receipts)
        const restored = JSON.parse(JSON.stringify(receipts))
        return [first, ingest("record", fault ? [] : restored)]
      },
      DecisionReplay(fault) {
        const approved = hash("revision 1")
        let published = false
        function publish(revision) {
          if (!fault && (published || approved !== hash(revision))) return false
          published = true
          return true
        }
        return [publish("revision 1"), publish("revision 2")]
      },
    }
    const scenarios = [
      ["ResetOnce", "unused", "consumed", "double-use", "consume", "replay"],
      ["RunRecovery", "running", "closed", "overwritten", "close", "lateClose"],
      ["IngestLedger", "pending", "recorded", "duplicated", "record", "restart"],
      ["DecisionReplay", "approved", "published", "republished", "publish", "retry"],
    ]
    for (const [id, initial, done, bad, first, second] of scenarios) {
      const bundle = machineDraft({
        ...machine,
        initial,
        states: [initial, done, bad],
        actions: [
          { id: first, actor: "client", from: initial, to: done },
          { id: second, actor: "client", from: done, to: done },
        ],
        bounds: "One operation and one replay",
        exclusions: ["external storage"],
        rules: [{ id, action: second, forbidden: bad, observation: "only the first write succeeds" }],
      })
      assert.equal((await tlc(bundle)).status, "pass", id)
      const [before, after] = bundle.controls[0].replace
      const mutant = await tlc({ ...bundle, model: bundle.model.replace(before, after) })
      assert.equal(mutant.invariant, "Safety0", id)
      assert.ok(mutant.witness.length)
      const contract = {
        obligations: [
          {
            rule: id,
            examples: [
              { case: first, kind: "positive", expected: true },
              { case: second, kind: "negative", expected: false },
            ],
          },
        ],
      }
      const run = (fault, remove) => {
        const rows = probes[id](fault).map((actual, index) => ({
          rule: id,
          case: index ? second : first,
          actual,
        }))
        if (remove) rows.pop()
        return observations(contract, JSON.stringify({ schemaVersion: 1, observations: rows })).status
      }
      assert.equal(run(false, false), "observed")
      assert.equal(run(true, false), "validation_mismatch")
      assert.equal(run(false, true), "partial")
    }
  },
)

it("leaves legacy, skill-only and local checkouts intact through preview, activation and disable", async (t) => {
  for (const local of [true, false]) {
    const { root, git, cli, config } = await fixture(t)
    config.storage = local ? "local" : "tracked"
    const hook = path.join(root, ".git/hooks/post-commit")
    await fs.writeFile(hook, "#!/bin/sh\nexit 0\n", { mode: 0o700 })
    const snapshot = async () => [
      git("status", "--porcelain"),
      git("rev-parse", "HEAD"),
      hash(await fs.readFile(hook)),
    ]
    const before = await snapshot()
    assert.equal((await cli("check")).status, "disabled")
    await cli("init", { mode: "advisory" })
    assert.equal((await cli("doctor")).mode, "off")
    for (const mode of ["advisory", "advisory", "off"]) {
      await cli("init", { mode, apply: true })
      assert.equal((await cli("doctor")).mode, mode)
      assert.deepEqual(await snapshot(), before)
    }
    config.features.formal = false
    await assert.rejects(cli("init", { mode: "advisory", apply: true }), /Enable/)
  }
})

it("rejects ambiguous sources and protects the initial draft across bounded repairs", async (t) => {
  const { root, config, cli, commit } = await fixture(t)
  await cli("init", { mode: "advisory", apply: true })
  const lane = { owner: "writer", status: "in-progress", task: "lease" }
  const invoke = (command, opts) =>
    runFormal({
      root,
      config,
      lane,
      actor: "writer",
      command,
      options: { lane: "a", contract: "Lease", ...opts },
    })
  const decision = { source: "rules.md", heading: "Ownership", action: "model" }
  await commit("rules.md", "# Ownership\nOwner\n# Ownership\nEveryone")
  await assert.rejects(invoke("decide", decision), /ambiguous/)
  await commit("rules.md", "# Ownership\nCurrent holder only")
  await invoke("decide", decision)
  const staged = await invoke("draft")
  const original = await fs.readFile(staged.draft, "utf8")
  await assert.rejects(invoke("draft", { repair: "3", reason: "retry" }), /Repair/)
  await assert.rejects(invoke("draft", { repair: "2", reason: "retry" }), /No failed/)
  const repaired = await invoke("draft", { repair: "1", reason: "select bounded example", template: "lease" })
  assert.equal(repaired.previous.file, staged.draft)
  assert.equal(await fs.readFile(staged.draft, "utf8"), original)
  await assert.rejects(invoke("draft", { repair: "1", reason: "overwrite" }), /already staged/)
})

it("uses a single invariant for rules with the same forbidden state", async () => {
  const { machineDraft } = await import("../src/brain_train/formal/machine.mjs")
  const other = { ...machine.rules[0], id: "Duplicate", action: "consume" }
  const bundle = machineDraft({ ...machine, rules: [...machine.rules, other] })
  assert.equal(bundle.controls[1].invariant, bundle.controls[0].invariant)
  assert.equal(bundle.cfg.match(/INVARIANT/g).length, 1)
  assert.notDeepEqual(bundle.controls[0].replace, bundle.controls[1].replace)
  const { tlc } = await import("../src/brain_train/formal/model.mjs")
  if (
    await fs.readFile(jar()).then(
      (bytes) => hash(bytes) === jarHash,
      () => false,
    )
  ) {
    for (const {
      invariant,
      replace: [before, after],
    } of bundle.controls) {
      const mutant = await tlc({ ...bundle, model: bundle.model.replace(before, after) })
      assert.equal(mutant.invariant, invariant)
    }
  }
})

it("permits a terminal transition in a finite safety machine", async () => {
  const { machineDraft } = await import("../src/brain_train/formal/machine.mjs")
  const { tlc } = await import("../src/brain_train/formal/model.mjs")
  const bundle = machineDraft({
    ...machine,
    actions: machine.actions.slice(0, 1),
    rules: [{ ...machine.rules[0], action: "consume" }],
  })
  if (
    await fs.readFile(jar()).then(
      (bytes) => hash(bytes) === jarHash,
      () => false,
    )
  ) {
    assert.equal((await tlc(bundle)).status, "pass")
  }
  assert.match(bundle.model, /UNCHANGED state/)
})

it("scores independently labeled Git changes with complete mapping and unknown-base controls", async (t) => {
  const cases = JSON.parse(await fs.readFile(new URL("formal/assessment-cases.json", import.meta.url)))
  const { root, git, commit } = await fixture(t)
  await fs.mkdir(path.join(root, "specs/tla"), { recursive: true })
  await fs.writeFile(path.join(root, "store.js"), "export function save() {}")
  await fs.writeFile(path.join(root, "shared.js"), "export const version = 1")
  const manifest = "specs/tla/contracts.json"
  const contracts = ["Alpha", "Beta"].map((id) => ({
    id,
    source: [{ path: "rules.md", heading: "Ownership" }],
    runtime: ["store.js"],
    dependencies: ["shared.js"],
    model: id + ".tla",
    config: id + ".cfg",
    obligations: [{ rule: "Own" }],
  }))
  const base = await commit(manifest, JSON.stringify({ schemaVersion: 1, contracts }))
  for (const [label, items] of Object.entries(cases))
    for (const item of items) {
      git("reset", "--hard", base)
      let head = base
      if (label === "mapped") {
        if (item.startsWith("Rename")) git("mv", "store.js", "new.js")
        else if (item.startsWith("Delete")) git("rm", manifest)
        else if (item.startsWith("Change"))
          await fs.writeFile(path.join(root, "shared.js"), "export const version = 2")
        else await fs.writeFile(path.join(root, "caller.js"), "import {save} from './store.js'")
        head = await commit("note.txt", item)
      } else if (label !== "clarify") head = await commit("edit.js", "// " + item)
      const result = await assess(root, { base: label === "clarify" ? "missing-base" : base, head })
      if (label === "mapped")
        assert.deepEqual(
          result.selected.map((c) => c.id),
          ["Alpha", "Beta"],
          item,
        )
      else if (label === "clarify") assert.equal(result.findings[0].kind, "unknown")
      else
        assert.equal(
          result.findings.some((f) => f.kind === "candidate"),
          label === "risk",
          item,
        )
    }
})

it("redacts unrecognized counters, phase values and source details from every reviewer prompt", async () => {
  const { summary } = await import("../src/brain_train/formal/index.mjs")
  const { dispatchPromptFor } = await import("../src/brain_train/local_review.mjs")
  const marker = "PRIVATE_027"
  const packet = {
    status: "review",
    head: "a".repeat(40),
    digest: "b".repeat(64),
    findings: [{ reason: marker, paths: [marker], decision: { reason: marker } }],
    checks: [
      {
        id: marker,
        status: "partial",
        pin: marker,
        phases: {
          model: { status: marker, distinct: marker, depth: marker, trace: marker },
          implementation: { status: "partial", error: marker },
        },
      },
    ],
  }
  const formal = summary(packet, "h")
  for (const mode of ["manual", "automatic", "report-only", "unavailable", "fallback", "resumed"]) {
    const prompt = dispatchPromptFor(mode, { laneId: "h", status: "needs-review", formal })
    assert.doesNotMatch(prompt, /PRIVATE_027/)
    assert.ok(prompt.includes(packet.digest.slice(0, 16)))
    assert.ok(prompt.includes(packet.head.slice(0, 12)))
  }
})

it("rehearses migration, checks the exact probe and restores the original trigger", async (t) => {
  const { root, base, cli, config } = await fixture(t)
  const { pin } = await import("../src/brain_train/formal/model.mjs")
  const bundle = leaseDraft()
  const dir = path.join(root, ".git/btrain-formal")
  const hook = path.join(root, ".git/hooks/post-commit")
  const source = { path: "rules.md", heading: "Ownership" }
  const pinHash = await pin(root, base, source)
  await fs.mkdir(path.join(dir, "specs/tla"), { recursive: true })
  const profile = {
    model: "Lease",
    inv: ["LeaseSafety"],
    files: ["rules.md"],
    mut: bundle.controls[0].replace,
    doc: source.path,
    section: source.heading,
  }
  await fs.writeFile(path.join(dir, "profile.json"), JSON.stringify(profile))
  await fs.writeFile(
    path.join(dir, "specs/tla/Lease.tla"),
    bundle.model.replace(
      "EXTENDS",
      "\\* Pinned to: rules.md § Ownership\n\\* Pinned-hash: " + pinHash + "\nEXTENDS",
    ),
  )
  await fs.writeFile(path.join(dir, "specs/tla/Lease.cfg"), bundle.cfg)
  const privateFile = path.join(root, "private.txt")
  await fs.writeFile(privateFile, "SYNTHETIC_MARKER")
  process.env.BTRAIN_SYNTHETIC_MARKER = "synthetic"
  t.after(() => {
    delete process.env.BTRAIN_SYNTHETIC_MARKER
  })
  await fs.writeFile(
    path.join(dir, "probe.py"),
    [
      "import os, socket",
      "assert 'BTRAIN_SYNTHETIC_MARKER' not in os.environ",
      "assert open('rules.md').read().startswith('# Ownership')",
      "try:",
      "    open(" + JSON.stringify(privateFile) + ")",
      "except PermissionError: pass",
      "else: raise AssertionError('unexpected external read')",
      "try:",
      "    socket.socket().bind(('127.0.0.1', 0))",
      "except PermissionError: pass",
      "else: raise AssertionError('unexpected network access')",
    ].join("\n"),
  )
  const content = [
    "#!/bin/sh",
    "# btrain-formal advisory v1. Local to this clone. Never veto a commit.",
    '/synthetic/bin/btrain-formal --hook || echo "[btrain-formal] Advisory needs attention. See btrain-formal --help." >&2',
    "exit 0",
    "",
  ].join("\n")
  await fs.writeFile(hook, content, { mode: 0o700 })
  const preview = await cli("migrate")
  assert.equal((await cli("doctor")).mode, "off")
  const options = {
    head: base,
    apply: true,
    "candidate-sha": preview.candidateSha,
    "hook-sha": preview.hookSha,
    "probe-sha": preview.probeSha,
  }
  await assert.rejects(cli("migrate", { ...options, "hook-sha": "stale" }), /preview/)
  await fs.writeFile(hook, content + "# custom\n")
  await assert.rejects(cli("migrate", options), /Unrecognized/)
  await fs.writeFile(hook, content)
  if (process.platform !== "darwin" || !(await cli("doctor")).verifiedJar) return
  assert.equal((await cli("migrate", options)).status, "active")
  assert.equal((await cli("doctor")).postCommit, false)
  assert.equal((await cli("check", { contract: "Lease" })).checks[0].status, "partial")
  const { directory, read, write } = await import("../src/brain_train/formal/storage.mjs")
  const file = path.join(directory(root), "adapters", "Lease.pilot.json")
  const [contract] = (await read(path.join(directory(root), "policy.json"))).contracts
  const examples = [
    { case: "fresh", kind: "positive", expected: true },
    { case: "stale", kind: "negative", expected: false },
  ]
  const report = examples.map((e) => ({ rule: "LeaseSafety", case: e.case, actual: e.expected }))
  const adapter = {
    schemaVersion: 1,
    contractSha: hash(contract),
    obligations: [{ rule: "LeaseSafety", examples }],
    source: "",
  }
  const check = async (rows, authorized = true) => {
    adapter.source = "print('" + JSON.stringify({ schemaVersion: 1, observations: rows }) + "')"
    await write(file, adapter)
    const sha = authorized ? hash(adapter) : preview.probeSha
    return (await cli("check", { contract: "Lease", "probe-sha": sha })).checks[0]
  }
  assert.equal((await check(report, false)).status, "unverified")
  assert.equal((await check(report)).phases.implementation.status, "observed")
  assert.equal((await cli("check", { contract: "Lease" })).checks[0].phases.implementation.reused, true)
  const oldDigest = hash(adapter)
  const newer = { ...adapter, source: adapter.source + "\n# revised" }
  await write(file, newer)
  const stale = await cli("check", { contract: "Lease", "probe-sha": oldDigest })
  assert.equal(stale.checks[0].phases.implementation.status, "unverified")
  assert.equal((await check(report.slice(1))).status, "partial")
  assert.equal((await check([report[0], { ...report[1], actual: true }])).status, "validation_mismatch")
  examples.push({ case: "invalid-kind", kind: "skipped", expected: true })
  assert.equal((await check(report)).status, "unverified")
  adapter.obligations = []
  assert.equal((await check(report)).status, "unverified")
  examples.pop()
  adapter.obligations = [{ rule: "LeaseSafety", examples }]
  adapter.source += "\n# after rollback"
  await write(file, adapter)
  assert.equal((await cli("migrate", { rollback: true, apply: true })).status, "restored")
  assert.deepEqual(await cli("migrate"), preview)
  assert.equal((await cli("migrate", options)).status, "active")
  assert.deepEqual(await read(file), adapter)
  const afterRollback = await cli("check", { contract: "Lease", "probe-sha": preview.probeSha })
  assert.equal(afterRollback.checks[0].phases.implementation.status, "unverified")
  assert.equal((await check(report)).phases.implementation.status, "observed")
  await fs.writeFile(hook, "#!/bin/sh\n# new user hook\n", { mode: 0o700 })
  await assert.rejects(cli("migrate", { rollback: true, apply: true }), /Unrecognized/)
  await fs.unlink(hook)
  config.features.formal = false
  assert.equal((await cli("migrate", { rollback: true, apply: true })).status, "restored")
  assert.equal(await fs.readFile(hook, "utf8"), content)
  assert.equal((await cli("doctor")).mode, "off")
})

it("rejects malformed, duplicate, escaping and executable declarations before staging", async (t) => {
  const { root, commit, cli } = await fixture(t)
  await cli("init", { mode: "advisory", apply: true })
  await fs.mkdir(path.join(root, "specs/tla"), { recursive: true })
  const c = {
    id: "Lease",
    runtime: ["rules.md"],
    source: [{ path: "rules.md", heading: "Ownership" }],
    model: "m.tla",
    config: "m.cfg",
    obligations: [{ rule: "Own" }],
  }
  for (const contracts of [
    [c, c],
    [{ ...c, runtime: ["../other"] }],
    [{ ...c, adapterHash: "grant" }],
    [{ ...c, source: [] }],
    [{ ...c, command: "run" }],
  ]) {
    const head = await commit("specs/tla/contracts.json", JSON.stringify({ schemaVersion: 1, contracts }))
    await assert.rejects(cli("import", { head, from: "manifest", apply: true }))
    assert.deepEqual((await cli("doctor")).contracts, [])
  }
})

it("separates missing tools, time limits, invalid output and unrelated invariant failures", async (t) => {
  const { tlc } = await import("../src/brain_train/formal/model.mjs")
  const bundle = leaseDraft()
  const previous = process.env.TLC_JAR
  const restore = () => {
    if (previous === undefined) delete process.env.TLC_JAR
    else process.env.TLC_JAR = previous
  }
  t.after(restore)
  process.env.TLC_JAR = path.join(os.tmpdir(), "absent-" + hash(t.name))
  assert.equal((await tlc(bundle)).status, "tool_unavailable")
  restore()
  assert.equal(verdict("Finished in 1s", 0).status, "invalid_input")
  if (
    await fs.readFile(jar()).then(
      (bytes) => hash(bytes) === jarHash,
      () => false,
    )
  ) {
    assert.equal((await tlc(bundle, 1)).status, "timeout")
    const { root, base } = await fixture(t)
    const { verify } = await import("../src/brain_train/formal/verify.mjs")
    const { pin } = await import("../src/brain_train/formal/model.mjs")
    const source = { path: "rules.md", heading: "Ownership" }
    bundle.controls[0].invariant = "WrongInvariant"
    const result = await verify(root, base, {
      id: "Lease",
      runtime: ["rules.md"],
      bundle,
      source: [{ ...source, pinned: await pin(root, base, source) }],
    })
    assert.equal(result.phases.control0.status, "counterexample")
    assert.equal(result.phases.control0.invariant, "LeaseSafety")
  }
})

it("invalidates each evidence input and rejects stale adapters at verdict time", async (t) => {
  const { root, commit, base, config, cli } = await fixture(t)
  const { verify } = await import("../src/brain_train/formal/verify.mjs")
  const { pin } = await import("../src/brain_train/formal/model.mjs")
  const { directory, write } = await import("../src/brain_train/formal/storage.mjs")
  const { recordDisposition } = await import("../src/brain_train/formal/index.mjs")
  const source = { path: "rules.md", heading: "Ownership" }
  const bundle = leaseDraft()
  await cli("init", { mode: "advisory", apply: true })
  const adapter = path.join(directory(root), "adapters", "Lease.py")
  await fs.mkdir(path.dirname(adapter))
  await fs.writeFile(adapter, "pass")
  for (const [name, content] of Object.entries({
    "Lease.tla": bundle.model,
    "Lease.cfg": bundle.cfg,
    "dep.py": "pass",
    "fixture.txt": "test",
    "worker.py": "pass",
  }))
    await fs.writeFile(path.join(root, name), content)
  const head = await commit("test.py", "pass")
  const c = {
    id: "Lease",
    declaration: "local",
    model: "Lease.tla",
    config: "Lease.cfg",
    candidate: true,
    bundle,
    adapterHash: hash("pass"),
    runtime: ["worker.py"],
    dependencies: ["dep.py"],
    harness: ["fixture.txt"],
    executableModel: "test.py",
    source: [{ ...source, pinned: await pin(root, head, source) }],
  }
  const inspect = async (rev, contract = c) => (await verify(root, rev, contract, { inspectOnly: true })).key
  const initial = await inspect(head)
  for (const file of ["worker.py", "dep.py", "test.py", "fixture.txt", "rules.md"]) {
    const original = await fs.readFile(path.join(root, file), "utf8")
    const changed = await commit(file, original + "\nchanged")
    assert.notEqual(await inspect(changed), initial, file)
    assert.equal(await inspect(await commit(file, original)), initial, file)
  }
  for (const delta of [
    { assumptions: ["more"] },
    { bounds: 1 },
    { obligations: [{ rule: "reduced" }] },
    { adapterHash: hash("other") },
    { fallback: ["other/"] },
  ])
    assert.notEqual(await inspect(head, { ...c, ...delta }), initial)
  for (const file of ["Lease.tla", "Lease.cfg"]) {
    const changed = await commit(file, "weakened")
    assert.equal((await verify(root, changed, c, { inspectOnly: true })).status, "stale_model")
    await commit(file, file.endsWith(".cfg") ? bundle.cfg : bundle.model)
  }
  await write(path.join(directory(root), "policy.json"), {
    schemaVersion: 1,
    mode: "advisory",
    contracts: [c],
  })
  const lane = {
    reviewBase: base,
    reviewHead: head,
    status: "needs-review",
    owner: "owner",
    reviewer: "peer",
  }
  const packet = await reviewPacket(root, config, "a", lane)
  const details = { summary: "formal " + packet.digest.slice(0, 16) + " accept" }
  assert.ok((await recordDisposition(root, config, "a", lane, details)).formal.acknowledged)
  await fs.writeFile(adapter, "# altered")
  assert.notEqual(await inspect(head), initial)
  assert.equal((await recordDisposition(root, config, "a", lane, details)).formal.status, "stale")
})

it("rejects self approval and changed policy or tampered packets", async (t) => {
  const { root, base, commit, config, cli } = await fixture(t)
  const { directory, read, write } = await import("../src/brain_train/formal/storage.mjs")
  const { recordDisposition } = await import("../src/brain_train/formal/index.mjs")
  await cli("init", { mode: "advisory", apply: true })
  const lane = {
    reviewBase: base,
    reviewHead: await commit("lease.js", "retry()"),
    status: "needs-review",
    owner: "same",
    reviewer: "same",
  }
  const packet = await reviewPacket(root, config, "a", lane)
  const details = { summary: "formal " + packet.digest.slice(0, 16) + " accept" }
  assert.equal((await recordDisposition(root, config, "a", lane, details)).formal.acknowledged, false)
  const file = path.join(directory(root), "packets", hash("a") + ".json")
  await write(file, { ...packet, status: "pass" })
  assert.equal((await readPacket(root, config, "a", lane)).status, "stale")
  await write(file, packet)
  const policyFile = path.join(directory(root), "policy.json")
  await write(policyFile, { ...(await read(policyFile)), revision: 2 })
  assert.equal((await readPacket(root, config, "a", lane)).status, "stale")
})

it("keeps private formal evidence out of Slack, review comments, analytics and other clones", async (t) => {
  const { root, base, commit, cli, config } = await fixture(t)
  const { renderCard } = await import("../src/brain_train/slack/render.mjs")
  const { buildPrBody, buildReviewRequestBody } = await import("../src/brain_train/pr-flow.mjs")
  const { createTraceBundle, recordTraceEvent } = await import("../src/brain_train/harness/trace-bundle.mjs")
  const { summary, recordDisposition } = await import("../src/brain_train/formal/index.mjs")
  await cli("init", { mode: "advisory", apply: true })
  const lane = {
    owner: "owner",
    reviewer: "peer",
    task: "lease retry",
    status: "needs-review",
    reviewHead: await commit("worker.js", "retryLease()"),
    reviewBase: base,
  }
  const packet = await reviewPacket(root, config, "a", lane)
  const marker = "PRIVATE_FORMAL_" + hash(root)
  const privatePacket = {
    ...packet,
    trace: marker,
    error: marker,
    source: marker,
    checks: [{ status: "partial", id: marker, phases: { model: { trace: marker } } }],
  }
  const details = await recordDisposition(root, config, "a", lane, {
    summary: "formal " + packet.digest.slice(0, 16) + " defer missing probe",
  })
  const enriched = { ...lane, formal: privatePacket }
  const bundle = await createTraceBundle({ repoRoot: root })
  const event = await recordTraceEvent(bundle.bundleDir, { type: "review", ...details })
  const external = [
    event,
    summary(privatePacket, "a"),
    renderCard(enriched),
    buildPrBody(enriched),
    buildReviewRequestBody(
      { id: "review", requestBody: "review" },
      { ...enriched, laneId: "a", headSha: packet.head },
    ),
  ]
  assert.ok(!JSON.stringify(external).includes(marker))
  assert.ok(!JSON.stringify(details).includes("retryLease"))
  const other = await fixture(t)
  await other.cli("init", { mode: "advisory", apply: true })
  assert.equal((await readPacket(other.root, other.config, "a", lane)).digest, undefined)
})

it("rejects absent and conflicting sources and expires owner decisions on a new revision", async (t) => {
  const { root, config, commit, base, cli } = await fixture(t)
  const lane = { owner: "owner", task: "worker retries lease", status: "in-progress" }
  const call = (command, options) =>
    runFormal({
      root,
      config,
      command,
      options: { lane: "a", contract: "objective", ...options },
      lane,
      actor: "owner",
    })
  await cli("init", { mode: "advisory", apply: true })
  const decide = { action: "model", source: "spec.md", heading: "FR-1" }
  await assert.rejects(call("decide", decide), /Missing/)
  await commit("spec.md", "## FR-1\nOnly the current worker may write.")
  await commit("machine.json", JSON.stringify({ ...machine, conflicts: ["FR-2"] }))
  await assert.rejects(call("decide", { ...decide, machine: "machine.json" }), /conflict/)
  await assert.rejects(call("draft", {}), /Confirm/)
  await call("decide", decide)
  const decision = async () =>
    (await call("assess", { base, head: "HEAD" })).findings.find((f) => f.id === "objective").decision
  assert.equal((await decision()).action, "model")
  await commit("spec.md", "## FR-1\nOnly an active worker may write.")
  assert.equal(await decision(), undefined)
  await assert.rejects(call("draft", {}), /Confirm/)
})

it("blocks uncertain lock takeover and detects foreign receipt inputs", async (t) => {
  const { root, base, git } = await fixture(t)
  const { verify } = await import("../src/brain_train/formal/verify.mjs")
  const { pin } = await import("../src/brain_train/formal/model.mjs")
  const { directory, write } = await import("../src/brain_train/formal/storage.mjs")
  const source = { path: "rules.md", heading: "Ownership" }
  const c = {
    id: "Lease",
    runtime: ["rules.md"],
    bundle: leaseDraft(),
    source: [{ ...source, pinned: await pin(root, base, source) }],
  }
  const inspect = async (dir) => (await verify(dir, base, c, { inspectOnly: true })).key
  const key = await inspect(root)
  const other = await fixture(t)
  const clone = path.join(other.root, "clone"),
    linked = path.join(other.root, "linked")
  git("clone", "-q", root, clone)
  git("worktree", "add", "-q", "--detach", linked, base)
  assert.notEqual(await inspect(clone), key)
  assert.equal(await inspect(linked), key)
  const lock = path.join(directory(root), key + ".lock")
  await write(lock, { nonce: "other", host: "other", pid: 123, worker: "starting" })
  await fs.utimes(lock, 0, 0)
  const attempts = await Promise.all([root, linked].map((dir) => verify(dir, base, c)))
  assert.deepEqual(
    attempts.map((r) => r.status),
    ["pending", "pending"],
  )
})

it("preserves legacy LaneLock artifacts and skill-only defaults through adoption", async (t) => {
  const { root, git, commit, cli } = await fixture(t)
  await fs.mkdir(path.join(root, "specs/tla"), { recursive: true })
  const files = ["specs/tla/LaneLock.tla", "specs/tla/LaneLock.cfg"]
  for (const file of files) await fs.copyFile(path.resolve(file), path.join(root, file))
  await commit("README.md", "Legacy fixture")
  const baseline = git("ls-files", "--stage")
  assert.equal((await cli("doctor")).mode, "off")
  await cli("init", { mode: "advisory", apply: true })
  assert.deepEqual((await cli("doctor")).contracts, [])
  await cli("init", { mode: "off", apply: true })
  assert.equal(git("ls-files", "--stage"), baseline)
  assert.equal(git("status", "--porcelain"), "")
  for (const file of files)
    assert.equal(hash(await fs.readFile(path.join(root, file))), hash(await fs.readFile(file)))
})
