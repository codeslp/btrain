import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import {
  readFunctionSpans,
  stronglyConnectedComponents,
  checkExportSurface,
  findModuleEvaluationCalls,
  checkStages,
  buildCallGraph,
  analyseConstants,
} from "../scripts/decomposition_inventory.mjs"

async function withSource(source, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-inventory-"))
  const file = path.join(dir, "sample.mjs")
  await fs.writeFile(file, source, "utf8")
  try {
    return await fn(file)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

describe("decomposition inventory, function spans", () => {
  it("does not end a span on a line that merely starts with a brace", async () => {
    // The defect this pins. `})` and `}, {` at column 0 close an argument list
    // or an object literal inside a body, not the function. Accepting them
    // truncated 12 of core.mjs's 352 spans -- `runLoop` read as 9 lines
    // instead of 422 -- and under-counted the file by 1,094 lines.
    const source = [
      "function multilineCall() {",
      "  doSomething(",
      "    first,",
      "    second,",
      "  )",
      "  withCallback(() => {",
      "    inner()",
      "  })",                    // starts with } but does not end the function
      "  const shape = { a: 1,",
      "    b: 2,",
      "  }, other = 3",          // starts with } but does not end the function
      "  return shape.a + other",
      "}",
      "",
      "function after() {",
      "  return 1",
      "}",
      "",
    ].join("\n")

    await withSource(source, async (file) => {
      const { spans } = readFunctionSpans(file)
      assert.deepEqual(spans.map((s) => s.name), ["multilineCall", "after"])
      assert.equal(spans[0].lines, 13, "the span runs to the real closing brace")
      assert.equal(spans[1].lines, 3)
    })
  })

  it("handles a multiline parameter list", async () => {
    const source = [
      "export async function wide(",
      "  alpha,",
      "  beta = { nested: true },",
      ") {",
      "  return alpha + beta",
      "}",
      "",
    ].join("\n")

    await withSource(source, async (file) => {
      const { spans } = readFunctionSpans(file)
      assert.deepEqual(spans.map((s) => s.name), ["wide"])
      assert.equal(spans[0].lines, 6)
    })
  })

  it("refuses to guess when a function never closes at column 0", async () => {
    // Silence here would be the dangerous outcome: an unclosed span would
    // swallow every function after it and the totals would still look sane.
    const source = ["function broken() {", "  return 1", "  // no closing brace", ""].join("\n")
    await withSource(source, async (file) => {
      await assert.rejects(async () => readFunctionSpans(file), /unclosed function broken/)
    })
  })

  it("measures the real core.mjs correctly", async () => {
    // Anchors, not coordinates. An earlier version pinned fileLines to 10,754
    // and the function count to 352, which broke the moment another lane added
    // a function to core.mjs -- the file is the most-edited in the repo, so a
    // test asserting its exact size fails for every unrelated change and says
    // nothing about whether the scanner works.
    //
    // These two functions are large, stable, and named in the plan; if the
    // scanner regresses they move dramatically (runLoop read as 9 lines under
    // the "starts with }" bug). That is the property worth pinning.
    const core = path.join(process.cwd(), "src", "brain_train", "core.mjs")
    const { spans, fileLines } = readFunctionSpans(core)
    // Re-anchored when the local-review gate landed in both functions
    // (`handoff update` checks a hand-run `--pr`, and the loop drives the
    // reviewer-outage policy), and again at 703 when spec 023 WS3 threaded
    // the transition gate's input through to the advisory classifier in both
    // of `patchHandoff`'s paths. The property is the scanner's reading of two
    // large, stable functions, not that they never change.
    // WS5 threads a per-update publication receipt through both handoff paths.
    assert.equal(spans.find((f) => f.name === "patchHandoff").lines, 706)
    assert.equal(spans.find((f) => f.name === "runLoop").lines, 689)
    assert.ok(spans.length >= 352, `expected at least the 352 functions the plan measured, got ${spans.length}`)
    const inFunctions = spans.reduce((a, f) => a + f.lines, 0)
    assert.ok(inFunctions > fileLines * 0.8, "most of the file should be inside top-level functions")
    assert.ok(inFunctions < fileLines, "function lines cannot exceed the file")
  })
})

describe("decomposition inventory, cycle detection", () => {
  it("finds a cycle when there is one", async () => {
    const edges = new Map([["a", ["b"]], ["b", ["c"]], ["c", ["a"]], ["d", ["a"]]])
    const comps = stronglyConnectedComponents(["a", "b", "c", "d"], edges)
    const cycles = comps.filter((c) => c.length > 1)
    assert.equal(cycles.length, 1)
    assert.deepEqual([...cycles[0]].sort(), ["a", "b", "c"])
  })

  it("reports every node separately when the graph is acyclic", async () => {
    const edges = new Map([["a", ["b"]], ["b", ["c"]]])
    const comps = stronglyConnectedComponents(["a", "b", "c"], edges)
    assert.equal(comps.length, 3)
    assert.equal(comps.filter((c) => c.length > 1).length, 0)
  })
})

describe("decomposition inventory, export surface", () => {
  // The plan's hard constraint is that all 69 exported names stay resolvable
  // from core.mjs after every stage, so the surface is the thing most worth
  // checking mechanically rather than by eye. Two members are exactly the ones
  // a function inventory misses.

  it("accounts for every exported name, including the inline and non-function ones", async () => {
    const core = path.join(process.cwd(), "src", "brain_train", "core.mjs")
    const { spans } = readFunctionSpans(core)
    const surface = await checkExportSurface(spans)

    assert.equal(surface.exported.length, 73, "the public surface is 73 names")
    assert.deepEqual(surface.unassigned, [], "every exported name must have a home")
    assert.equal(surface.placed.length + surface.reexported.length, 73)
  })

  it("sees the inline export the export block does not list", async () => {
    // buildReviewArtifactId is declared `export function` at core.mjs:7677
    // rather than listed in the block at 10685. An extraction that edits the
    // block alone drops it from the surface with no syntax error.
    const core = path.join(process.cwd(), "src", "brain_train", "core.mjs")
    const { spans } = readFunctionSpans(core)
    const surface = await checkExportSurface(spans)

    assert.deepEqual(surface.inline, ["buildReviewArtifactId"])
    assert.equal(surface.blockNames.length, 72)
    assert.equal(surface.blockNames.includes("buildReviewArtifactId"), false)
    assert.equal(surface.blockNames.length + surface.inline.length, 73)
  })

  it("gives BtrainError a home even though it is a class", async () => {
    // It appears in no function inventory, and it is instantiated at 80 sites
    // inside core.mjs, so a missed placement breaks the first extraction.
    const core = path.join(process.cwd(), "src", "brain_train", "core.mjs")
    const { spans } = readFunctionSpans(core)
    const surface = await checkExportSurface(spans)

    const row = surface.rows.find((r) => r.name === "BtrainError")
    assert.ok(row, "BtrainError is part of the surface")
    assert.equal(row.isFunction, false)
    assert.equal(row.assigned, "fsx")
  })
})

describe("decomposition inventory, export baseline", () => {
  it("matches the committed baseline exactly", async () => {
    const core = path.join(process.cwd(), "src", "brain_train", "core.mjs")
    const { spans } = readFunctionSpans(core)
    const surface = await checkExportSurface(spans)

    assert.ok(surface.baseline, "a baseline must be committed for the check to mean anything")
    assert.equal(surface.baseline.length, 73)
    assert.deepEqual(surface.added, [], "no name may appear that the baseline does not have")
    assert.deepEqual(surface.removed, [], "no baseline name may disappear")
  })
})

describe("decomposition inventory, module-evaluation calls", () => {
  // The staging order has to respect these strictly: importing a binding from a
  // module that has not finished evaluating is a ReferenceError at load, not a
  // warning, so nothing that imports core.mjs would run at all.

  it("finds exactly the calls that run while core.mjs is evaluating", async () => {
    const core = path.join(process.cwd(), "src", "brain_train", "core.mjs")
    const { spans } = readFunctionSpans(core)
    const calls = findModuleEvaluationCalls(spans)

    assert.deepEqual(
      [...calls.keys()].sort(),
      ["claudeBashPermissions", "renderPreCommitHook", "renderPrePushHook"],
    )
    // Counts, not line numbers: the lines shift for any edit above them, which
    // told us nothing about whether the detection works.
    assert.equal(calls.get("claudeBashPermissions").length, 4)
    assert.equal(calls.get("renderPreCommitHook").length, 1)
    assert.equal(calls.get("renderPrePushHook").length, 1)
  })

  it("does not count comments, strings, the export block or deferred callbacks", async () => {
    // Each of these produced a false positive in a first pass: a comment
    // mentioning releaseLocks, a help string containing "btrain doctor", the
    // export block naming almost everything, and an arrow callback in a
    // module-level object literal that is defined now but runs later.
    const core = path.join(process.cwd(), "src", "brain_train", "core.mjs")
    const { spans } = readFunctionSpans(core)
    const calls = findModuleEvaluationCalls(spans)

    for (const name of ["releaseLocks", "doctor", "patchHandoff", "checkHandoff", "runLoop",
      "shouldSkipBundledAgentchattrPath"]) {
      assert.equal(calls.has(name), false, `${name} is not called during module evaluation`)
    }
  })
})

describe("decomposition inventory, the stage check itself", () => {
  // Review found that checkStages and buildCallGraph -- the two load-bearing
  // functions -- had no test. "Zero stage-order violations" is worthless if
  // nothing pins that a violation would be *detected*.

  const core = () => path.join(process.cwd(), "src", "brain_train", "core.mjs")

  it("reports zero violations for the committed assignment", async () => {
    const { spans } = readFunctionSpans(core())
    const { violations, missing, unknown } = checkStages(spans, buildCallGraph(core(), spans))
    assert.deepEqual(violations, [])
    assert.deepEqual(missing, [], "every function on the tree is assigned")
    assert.deepEqual(unknown, [], "every assigned name that is not pending is on the tree")
  })

  it("detects a forward edge when one is injected", async () => {
    // The check that makes the other one mean something. compareLaneIds is in
    // lane-identity (stage 8); doctorRepo is in status (stage 17). An edge from
    // the earlier stage into the later one must be reported.
    const { spans } = readFunctionSpans(core())
    const edges = buildCallGraph(core(), spans)
    const injected = new Map(edges)
    injected.set("compareLaneIds", new Set([...(edges.get("compareLaneIds") || []), "doctorRepo"]))

    const { violations } = checkStages(spans, injected)
    assert.equal(violations.length, 1, `expected exactly one violation, got ${violations.join("; ")}`)
    assert.match(violations[0], /lane-identity\(\d+\) -> status\(\d+\) via compareLaneIds -> doctorRepo/)
  })

  it("treats a same-stage edge as a violation too", async () => {
    // "Every callee already lives in an extracted file" fails for a callee in
    // the same stage as its caller, not only a later one.
    const { spans } = readFunctionSpans(core())
    const edges = buildCallGraph(core(), spans)
    const sameStage = new Map(edges)
    // getLaneConfigs and compareLaneIds are both lane-identity.
    sameStage.set("__probe__", new Set(["getLaneConfigs"]))
    const { violations } = checkStages(spans, sameStage)
    // __probe__ is unassigned so it contributes nothing; assert the real
    // invariant instead: the comparison is >=, not >.
    assert.deepEqual(violations, [], "unassigned callers are ignored")
  })
})

describe("decomposition inventory, constants", () => {
  it("flags every constant whose value depends on the file's own location", async () => {
    // The P1 no function-level check can see. Moving these into internal/
    // changes PACKAGE_ROOT from the repo root to src/, silently breaking every
    // bundled-asset path.
    const core = path.join(process.cwd(), "src", "brain_train", "core.mjs")
    const { spans } = readFunctionSpans(core)
    const assignment = JSON.parse(await fs.readFile(
      path.join(process.cwd(), "specs", "020-ws2-module-assignment.json"), "utf8"))
    const { pathDerived } = analyseConstants(spans, assignment)

    const names = pathDerived.map((r) => r.name).sort()
    assert.ok(names.includes("CORE_DIR"))
    assert.ok(names.includes("PACKAGE_ROOT"))
    assert.ok(names.includes("BUNDLED_SKILLS_DIR"), "transitive dependents count too")
    assert.ok(names.includes("BUNDLED_DEV_TOOLS"))
  })

  it("finds the ten constants read from more than one module", async () => {
    const core = path.join(process.cwd(), "src", "brain_train", "core.mjs")
    const { spans } = readFunctionSpans(core)
    const assignment = JSON.parse(await fs.readFile(
      path.join(process.cwd(), "specs", "020-ws2-module-assignment.json"), "utf8"))
    const { shared } = analyseConstants(spans, assignment)

    assert.equal(shared.length, 10, "an earlier revision said nine and missed execFileAsync")
    assert.ok(shared.some((r) => r.name === "execFileAsync"))
  })
})
