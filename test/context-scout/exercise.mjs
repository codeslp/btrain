// A synthetic stand-in for the shared exercise, written for these tests. The
// real one stays in Pronto and is read only when a maintainer supplies it.
export const source = () => ({
  id: "context-scout-coverage", version: 1, status: "proposed", trigger: "Mirrored results",
  inputs: {
    question: "What does the guide promise, and does the test pass?", criteria: ["documented-rule", "current-test"],
    origins: {
      handbook: { observation: "The handbook states the rule.", supports: "documented-rule", requires: { handbook: "h1" } },
      check: { observation: "The no-write test passed.", supports: "current-test", requires: { code: "c1", test: "t1" } },
    },
    results: { a: "handbook", b: "handbook", c: "check" },
    steps: [
      { id: "mirrors", add: ["a", "b"], revisions: { handbook: "h1", code: "c1", test: "t1" } },
      { id: "complement", add: ["c"], revisions: { handbook: "h1", code: "c1", test: "t1" } },
      { id: "edited", add: [], revisions: { handbook: "h1", code: "c2", test: "t1" } },
    ],
  },
  expected: {
    mirrors: { covered: ["documented-rule"], missing: ["current-test"], eligibleOrigins: 1, stale: [] },
    complement: { covered: ["documented-rule", "current-test"], missing: [], eligibleOrigins: 2, stale: [] },
    edited: { covered: ["documented-rule"], missing: ["current-test"], eligibleOrigins: 1, stale: ["check"] },
  },
  recheck: "Recheck on change.",
})

export const given = () => {
  const { id, version, inputs } = source()
  return { id, version, inputs }
}
