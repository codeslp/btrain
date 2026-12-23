import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { scout } from "../../src/context_scout/scout.mjs"
import { readFileSync } from "node:fs"
import { questions } from "../../src/context_scout/questions.mjs"
import { fixture } from "./repo.mjs"

test("routine copy and whitespace edits skip before inventory with a reason", async () => {
  for (const task of ["Fix spelling in a README heading", "Remove trailing whitespace in the comment",
    "Correct punctuation in a local label", "Fix a typo in documentation", "Reword the button label"]) {
    const r = await scout({ repo: "no-checkout-needed", task })
    assert.equal(r.action, "skip", task)
    assert.ok(r.reason && !r.counts.scanned && !r.counts.externalCalls)
  }
})

test("explicit and risky requests never inherit the routine skip", async t => {
  const { repo } = fixture(t, { "README.md": "label" })
  const typo = "Fix a typo in the README"
  for (const options of [{ mode: "discover" }, { kind: "review" }, { history: true },
    { criterion: ["implementation"] }, { task: "Fix a typo in permission checks" },
    { task: "Fix a typo in the README and update the migration" },
    { task: "Change the button label when payment fails" }, { task: "Review the comment typo" }]) {
    assert.equal((await scout({ repo, task: typo, ...options })).action, "search")
  }
})

// These requests misled a wider rule while it was being built or attacked. Any later attempt must
// pass them, and passing them does not show that new wording is safe.
test("wording that misled a wider rule is searched", () => {
  const risky = JSON.parse(readFileSync(new URL("./risky-requests.json", import.meta.url), "utf8"))
  assert.equal(risky.length, 375)
  const skipped = risky.filter(task => questions(task, undefined, [], false, "auto").kind === "routine")
  // The short phrase list has always skipped these two vague requests.
  assert.deepEqual(skipped, ["Proofread the docs", "Fix the typo"])
})
