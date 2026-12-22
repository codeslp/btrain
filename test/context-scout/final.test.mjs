import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { scout } from "../../src/context_scout/scout.mjs"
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
