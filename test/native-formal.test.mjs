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
    await fs.writeFile(path.join(dir, "contracts.json"), JSON.stringify({ schemaVersion: 1, contracts: [spec] }))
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
    assert.equal(modelOnly.phases.implementation, undefined)
    if (process.platform !== "darwin") return
    const staged = await cmd("import", { head, from: "manifest", adapter: "local", apply: true })
    const run = async (rev) => (await cmd("check", { head: rev, base, "probe-sha": staged.probeSha })).checks[0]
    const ok = await run(head)
    assert.equal(ok.phases.model.status, "pass")
    assert.equal(ok.phases.implementation.status, "observed")
    const repeated = await run(head)
    assert.ok(repeated.phases.model.reused)
    await fs.mkdir(path.join(root, "lib"))
    const changed = await commit("lib/new.py", "pass")
    const recheck = (await cmd("check", { head: changed })).checks[0]
    assert.notEqual(recheck.key, ok.key)
    assert.equal(recheck.phases.implementation.status, "unverified")
    const broken = await run(await commit("worker.py", "def ack(w): return 1"))
    assert.equal(broken.phases.model.status, "pass")
    assert.equal(broken.status, "validation_mismatch")
    assert.equal((await cmd("check", { head: "HEAD" })).checks[0].status, "validation_mismatch")
  },
)
it("measures ordinary assessment with a warm history", { skip: !process.env.BTRAIN_FORMAL_BENCH }, async (t) => {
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
})
