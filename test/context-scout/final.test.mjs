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

test("distinctive words across declarations and body can promote a buried source without crowding out a test", async t => {
  const files = { "shipping.js": "function validateAddress(x) {\n  return x.postalCode && x.international\n}",
    "shipping.test.js": "test('validate international postal code', () => {})" }
  for (let i = 0; i < 7; i++) files["a" + i + ".js"] = "function validatePostalCode() { return true }"
  const { repo } = fixture(t, files)
  const r = await scout({ repo, task: "How do we validate international postal code for an address?" })
  assert.equal(r.sources.length, 5)
  assert.ok(r.sources.some(h => h.path === "shipping.js"))
  assert.ok(r.sources.some(h => h.path === "shipping.test.js"))
})

test("a returned local result traces a computation named by the binding", async t => {
  const { repo } = fixture(t, { "cart.js": "function calculateCartTotal(input) {\n  const regionalDiscount = adjust(input)\n  return regionalDiscount\n}" })
  const [hit] = (await scout({ repo, task: "How does calculateCartTotal compute the regional discount?" })).sources
  assert.equal(hit.line, 2)
  assert.equal(hit.role, "initializer")
})

test("a sparse literal in a declaration can supply a lead without overriding an exact search", async t => {
  const { repo } = fixture(t, {
    "api.py": "def reconcile(account):\n    return account",
    "notes.py": "# reconcile",
  })
  const task = "Where do we reconcile balances?"
  const r = await scout({ repo, task })
  assert.deepEqual(r.sources.map(h => h.path), ["api.py"])
  assert.equal(r.sources[0].basis, "literal-definition")
  assert.equal((await scout({ repo, task, mode: "exact" })).sources.length, 0)
  assert.equal((await scout({ repo, task: '"reconcile balances"' })).sources.length, 0)
  assert.equal((await scout({ repo, task, history: true })).sources.length, 0)
})

test("return questions cite a unique return in the selected function, never a nested one", async t => {
  for (const [file, body] of [
    ["cart.js", "function computeCartTotal(x) {\n  function helper() { return 5 }\n  return x * 2\n}"],
    ["cart.py", "def compute_cart_total(x):\n    def helper(): return 5\n    return x * 2"],
  ]) {
    const { repo } = fixture(t, { [file]: body })
    const [hit] = (await scout({ repo, task: "What does compute cart total return?" })).sources
    assert.equal(hit.line, 3)
    assert.equal(hit.role, "return")
    assert.equal(hit.definitionLine, 1)
  }
})

test("a file signal never displaces a test-linked definition", async () => {
  const { fieldRanking } = await import("../../src/context_scout/ranking.mjs")
  const linked = { kind: "source", path: "linked.js" }
  const check = { kind: "test" }
  const unrelated = { kind: "source" }
  const facts = new WeakMap([[check, { target: linked }]])
  const ranking = fieldRanking({ literal: "calculate final discount", terms: ["calculate", "final", "discount"], facts })
  ranking.document(new Set(["discount"]), 100).bind(linked)
  ranking.document(new Set(["calculate", "final", "discount"]), 100).bind(unrelated)
  const hits = [check, linked]
  ranking.select(hits, [check, linked, unrelated])
  assert.equal(hits[1], linked)
})
