import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { routine } from "../../src/context_scout/routine.mjs"

// Written for development by three separate authors and by hand. They show what
// the rule was built on, so they are no measure of how it does on new wording.
const cases = JSON.parse(readFileSync(new URL("./routine-cases.json", import.meta.url), "utf8"))

test("no risky request is skipped", () => {
  assert.equal(cases.search.length, 277)
  assert.deepEqual(cases.search.filter(routine), [])
})

test("routine requests are still recognized", () => {
  assert.equal(cases.skip.length, 170)
  const missed = cases.skip.filter(task => !routine(task))
  assert.ok(missed.length <= 22, missed.join("\n"))
})

test("one word can turn a routine request into a search", () => {
  for (const [safe, risky] of [
    ["Fix the typo in the README", "Fix the typo in the README and the loader"],
    ["Fix the typo in the comment", "Fix the typo in the comment parser"],
    ["Fix the typo in docs/setup.md", "Fix the typo in docs/license.md"],
    ["Fix the typo in the docs", "Fix the typo in the flag in the docs"],
    ["Rename the local variable a to b", "Rename the exported variable a to b"],
    ["Rename the private helper _a to _b", "Rename the private helper _a used by plugins to _b"],
    ["Fix the indentation in app.js", "Fix the indentation in app.py"],
    ["Remove trailing whitespace in app.py", "Remove trailing whitespace in app.yaml"],
    ["Change the date in the order fixture to 2024-01-01", "Change the expected date in the order fixture to 2024-01-01"],
    ['Change the button label to "Go"', 'Change the button labels to "Go"'],
    ['Change the button label to "Go"', 'Change the button label to "Pay $5"'],
    ['Change the button label to "Go"', 'Change the button label to "Accept terms"'],
    ['Change the button label to "Go"', 'Change the button label to "Go" when it loads'],
    ['Change the button label to "Go"', 'Change the config label to "Go"'],
    ['Change the button label to "Go"', "Change the button label"],
    ["Fix the typo in README.md", 'Fix the typo in README.md, change the button label to "Go"'],
    ["Fix the typo in the README", "Fix the typo in the README; the parser"],
    ["Fix the typo in the README", "Fix the component with the typo in the README"],
    ["Remove trailing whitespace in the comment", "Remove trailing whitespace in the comment in app.js from lib.js"],
    ['Change "teh" to "the" in the README', 'Change "max_size" to "maxSize" in the README'],
  ]) {
    assert.ok(routine(safe), safe)
    assert.ok(!routine(risky), risky)
  }
})

test("a long request is a search and never slows matching", () => {
  const long = "Fix the typo in the comment in " + "a ".repeat(100_000)
  const started = performance.now()
  assert.equal(routine(long), false)
  for (const fill of ["a", "in the ", "<text> ", "label ", "' "]) assert.equal(routine(("Fix the typo in the comment in " + fill.repeat(200)).slice(0, 239) + "!x"), false)
  assert.ok(performance.now() - started < 1000)
})
