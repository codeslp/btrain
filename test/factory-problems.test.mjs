// Spec 029 FR-054-FR-059: problems that a run finds outside its own work.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { collectIntake, renderIntake } from "../src/brain_train/factory/intake.mjs"
import { foldEvents } from "../src/brain_train/factory/ledger.mjs"
import { cleanProblems, fixProblem, fixSpec, splitProblems } from "../src/brain_train/factory/problems.mjs"
import { nextStep } from "../src/brain_train/factory/reconcile.mjs"
import { readStatus, renderReport } from "../src/brain_train/factory/report.mjs"
import { eventMessage } from "../src/brain_train/factory/slack.mjs"
import { active } from "./helpers/factory-active.mjs"
import { git } from "./helpers/factory-run.mjs"

const NOW = Date.parse("2026-01-10T12:00:00Z")
const A = "a".repeat(40), B = "b".repeat(40)
const problem = (extra = {}) => ({ severity: "serious", title: "Scores move to another drill", evidence: "Change the source, then grade", suggestion: "Bind the text", files: ["lib/grade.mjs", "test/grade.test.mjs"], ...extra })
const feature = (id, extra = {}) => ({ id, repo: "app", files: [`src/${id}`], slices: 1, builder: "claude", dependsOn: [], ...extra })

/** A run in which feature `one` finished one build that reported `list`. */
function history(list, { features = [feature("one")], found_fixes = 1 } = {}) {
  const events = [
    { type: "run-started", digest: "d", startedAt: new Date(NOW).toISOString(), permissions: ["allow.same_lab_review"], limits: { workers: 2, check_runs: 1, slices_per_feature: 3, fix_rounds: 2, found_fixes }, features },
    { type: "job-planned", job: "b", kind: "build", feature: "one", slice: 1, attempt: 1, head: A },
    { type: "job-ended", job: "b", outcome: "completed", head: B, problems: list },
  ]
  const fold = () => foldEvents(events.map((event, index) => ({ seq: index + 1, at: new Date(NOW + index).toISOString(), ...event })))
  return { fold, add: (...more) => { events.push(...more); return fold() } }
}
const approve = [
  { type: "job-planned", job: "c", kind: "check", feature: "one", slice: 1, attempt: 1, head: B },
  { type: "check-recorded", job: "c", feature: "one", head: B, passed: true },
  { type: "job-planned", job: "r", kind: "review", feature: "one", slice: 1, attempt: 1, head: B, reviewer: "claude-reviewer", tier: "same-lab", unavailable: [] },
  { type: "verdict-recorded", job: "r", feature: "one", head: B, reviewer: "claude-reviewer", tier: "same-lab", lane: "a", decision: "approved" },
  { type: "feature-ready", feature: "one", head: B },
]

describe("found problems", { concurrency: 4 }, () => {
  it("reads a reviewer's list and keeps the verdict text apart", () => {
    const { text, problems } = splitProblems("Good change.\nFOUND[serious] It leaks | see a.mjs | hide it | `lib/a.mjs`, test/a.test.mjs. FOUND[minor] Slow | reads twice | cache | ")
    assert.equal(text, "Good change.")
    assert.deepEqual(problems, [
      { severity: "serious", title: "It leaks", evidence: "see a.mjs", suggestion: "hide it", files: ["lib/a.mjs", "test/a.test.mjs"] },
      { severity: "minor", title: "Slow", evidence: "reads twice", suggestion: "cache", files: [] },
    ])
    assert.deepEqual(splitProblems("Nothing was FOUND here"), { text: "Nothing was FOUND here", problems: [] })
    assert.deepEqual(splitProblems(undefined), { text: "", problems: [] })
  })

  it("drops reports without evidence and paths outside the project", () => {
    assert.deepEqual(cleanProblems([{ title: "x" }, null, "text", { evidence: "y" }]), [])
    assert.deepEqual(cleanProblems("text"), [])
    assert.deepEqual(cleanProblems([problem({ severity: "urgent", files: ["../x", "/etc/passwd", "a/*.js", "./lib/a.mjs"] })])[0], { ...problem(), severity: "minor", files: ["lib/a.mjs"] })
    assert.equal(cleanProblems(Array(9).fill(problem())).length, 5)
  })

  it("lists the same problem once and different ones apart", () => {
    const { problems } = history([
      problem({ severity: "minor" }), problem({ title: "scores move to another drill." }), problem({ title: "Scores go to another drill", files: ["lib/grade.mjs"] }),
      problem({ title: "Scores move to another screen", files: ["lib/other.mjs"] }),
    ]).fold()
    assert.deepEqual(problems.map(({ id, seen, severity }) => [id, seen, severity]), [["p1", 3, "serious"], ["p2", 1, "serious"]])
  })

  it("fixes only a serious problem, within the charter, after the planned work", () => {
    const why = (list, options, ...events) => { const state = history(list, options).add(...events); return fixProblem(state, state.problems[0]) }
    assert.match(why([problem()], { found_fixes: 0 }, ...approve), /allows no fixes/)
    assert.match(why([problem()], { found_fixes: null }, ...approve), /allows no fixes/, "a run that started before this setting")
    assert.match(why([problem({ severity: "minor" })], {}, ...approve), /not serious/)
    for (const files of [["lib/grade.mjs"], ["test/grade.test.mjs"], []]) assert.match(why([problem({ files })], {}, ...approve), /both a source file and a test file/)
    assert.match(why([problem({ files: [".github/workflows/x.yml", "test/a.test.mjs"] })], {}, ...approve), /protected/)
    assert.match(why([problem({ files: ["src/one/a.mjs", "test/a.test.mjs"] })], {}, ...approve), /one uses the same files/)
    assert.match(why([problem()], {}), /planned work comes first/)
    assert.match(why([problem()], { features: [feature("one"), feature("two")] }, ...approve), /planned work comes first/)
    // Nothing can start `two` while the owner is away.
    assert.equal(why([problem()], { features: [feature("one"), feature("two", { dependsOn: ["one"] })] }, ...approve), "")
    assert.equal(why([problem()], { features: [feature("one"), feature("two", { repo: "web" })] }, ...approve), "")
  })

  it("adds one fix at a time up to the limit, and the ledger refuses more", () => {
    const run = history([problem(), problem({ title: "Backups lose a file", files: ["lib/backup.mjs", "test/backup.test.mjs"] })])
    const state = run.add(...approve)
    const step = (world = {}) => nextStep({ state: run.fold(), configs: { app: { agents: { active: ["claude", "claude-reviewer"], runners: { claude: "claude -p", "claude-reviewer": "claude -p" } } } }, record: { providers: {} }, heads: { app: A }, ownerLocks: { app: [] }, results: {}, now: NOW, ...world }).event
    assert.deepEqual(step(), { type: "fix-added", feature: "one", problem: "p1" })
    assert.deepEqual(step({ ownerLocks: { app: ["lib/grade.mjs"] } }), { type: "fix-added", feature: "one", problem: "p2" }, "the owner's files stay free")
    for (const ownerLocks of [{ app: null }, { app: [""] }]) assert.equal(step({ ownerLocks }), null)
    assert.throws(() => run.add({ type: "fix-added", feature: "one", problem: "p9" }), /Unknown problem/)
  })

  it("counts a fix against the limit and records the permission", () => {
    const run = history([problem(), problem({ title: "Backups lose a file", files: ["lib/backup.mjs", "test/backup.test.mjs"] })])
    const state = run.add(...approve, { type: "fix-added", feature: "one", problem: "p1" })
    const { id } = fixSpec(state.problems[0])
    assert.equal(id, "fix-p1-scores-move-to-another-drill")
    assert.deepEqual([state.features[id].state, state.features[id].builder, state.features[id].files], ["queued", "claude", problem().files])
    assert.deepEqual(state.permissionsUsed.at(-1), { action: "found-fix", charterKey: "limits.found_fixes", digest: "d", feature: id, at: state.permissionsUsed.at(-1).at })
    assert.throws(() => run.add({ type: "fix-added", feature: "one", problem: "p2" }), /allows 1 such fix/)
  })

  it("tells the owner at once about a serious problem, in the message of its event", () => {
    const status = { features: [{ id: "one", repo: "app" }], problems: [{ ...problem(), id: "p1", seq: 3 }, { ...problem({ severity: "minor", title: "<!channel> slow" }), id: "p2", seq: 4 }] }
    const serious = eventMessage({ type: "job-ended", feature: "one", seq: 3 }, status)
    assert.equal(serious.loud, true)
    assert.match(serious.text, /\*Found p1, serious:\* Scores move to another drill\. Change the source/)
    const minor = eventMessage({ type: "verdict-recorded", feature: "one", decision: "approved", reviewer: "r", seq: 4 }, status)
    assert.equal(minor.loud, false)
    assert.match(minor.text, /approved a slice[\s\S]*Found p2, minor/)
    assert.doesNotMatch(minor.text, /<!/)
    assert.equal(eventMessage({ type: "job-ended", feature: "one", seq: 5 }, status), null)
  })
})

describe("a fix for a found problem", { concurrency: 3 }, () => {
  const REPORT = `finish({ other_problems: [${JSON.stringify(problem({ title: "Greeting is wrong", files: ["lib/greet.txt", "test/greet.txt"] }))}] })`
  const CHECK = `import fs from "node:fs"
const read = (file) => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
process.exit(read("test/greet.txt") && read("test/greet.txt") !== read("lib/greet.txt") ? 1 : 0)\n`
  const files = { ".btrain/project.toml": '[agents.runners]\n"claude" = "claude -p"\n"codex-reviewer" = "codex -m x"\n', "lib/greet.txt": "bye", "check.mjs": CHECK }
  const features = '[[features]]\nid = "one"\nrepo = "app"\ngoal = "Goal"\nfiles = ["src"]\nexclude = []\nacceptance = ["It works"]\nslices = ["Only slice"]'
  const start = (t, fix) => active(t, { features, files, extra: "[limits]\nfound_fixes = 1", builder: `if (prompt.includes("# The reported problem")) { ${fix} } else { commit("src/b.txt", "x"); ${REPORT} }` })
  const play = async (run, rounds) => { for (let i = 0; i < rounds; i += 1) { await run.tick(); await run.work() } return run.ledger() }
  const FIX = "fix-p1-greeting-is-wrong"

  it("goes from a report to a proven fix that waits for the owner", async (t) => {
    const run = await start(t, 'if (fs.existsSync("src/b.txt")) process.exit(3); commit("test/greet.txt", "hi", "test"); commit("lib/greet.txt", "hi"); finish()')
    const state = await play(run, 9)
    assert.equal(state.features.one.state, "ready")
    assert.equal(state.features[FIX].state, "ready")
    const text = await fs.readFile(path.join(run.runDir, "features", FIX, "pull-request.md"), "utf8")
    assert.match(text, /^# Fix a problem that was found during the run: Greeting is wrong/)
    assert.equal(git(run.project, "rev-parse", "HEAD"), run.base)
    const status = await readStatus(run.root, run.runDir, { now: Date.now() })
    assert.match(renderReport(status, run.runDir), /## Problems found along the way\n- \*\*p1, serious\*\* in app: Greeting is wrong\..*Fixed in fix-p1-greeting-is-wrong/)
  })

  it("does not pass while the tests also pass without the fix", async (t) => {
    const run = await start(t, 'commit("lib/greet.txt", "hi " + Date.now()); if (prompt.includes("No test file changed")) commit("test/greet.txt", ""); finish()')
    const state = await play(run, 7)
    const checks = Object.values(state.jobs).filter((job) => job.feature === FIX && job.kind === "check")
    const feedback = await Promise.all(checks.map(async ({ job }) => JSON.parse(await fs.readFile(path.join(run.runDir, "jobs", job, "result.json"), "utf8")).feedback))
    assert.match(feedback[0], /No test file changed/)
    assert.match(feedback[1], /also pass without the fix/)
    assert.equal(Object.values(state.jobs).some((job) => job.feature === FIX && job.kind === "review"), false)
  })

  it("keeps what a reviewer found, and the next intake asks about it", async (t) => {
    const run = await active(t, { features, review: 'verdict("resolve", "Read it. FOUND[minor] Old docs | README is stale | update it | README.md")' })
    const state = await play(run, 4)
    assert.deepEqual(state.problems.map(({ id, title, files: named, fix }) => [id, title, named, fix]), [["p1", "Old docs", ["README.md"], null]])
    const intake = await collectIntake({ root: run.root, home: run.root, offline: true, now: Date.now() })
    assert.match(renderIntake(intake), /## Problems that the last run found[\s\S]*- app p1, minor: Old docs\. README is stale/)
  })
})
