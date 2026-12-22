import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { managed } from "./lane.mjs"

const surfaces = [".claude/skills", ".agents/skills"]
const skill = (surface, name) => readFileSync(join(surface, name, "SKILL.md"), "utf8")
const callers = ["bug-rca", "code-simplifier", "context-scout", "deploy-debug", "feedback-triage", "secure-by-default", "speckit-plan"]
const helpers = x => readdirSync(x.repo, { recursive: true }).map(String)
  .filter(name => /-context\.sh$/.test(name)).map(name => basename(name))

test("every skill that calls a provider helper checks its feature and the local receipt first", () => {
  for (const surface of surfaces) {
    const direct = readdirSync(surface).filter(name => existsSync(join(surface, name, "SKILL.md")) &&
      /(?:unblocked|zvec)-context\.sh/.test(skill(surface, name)))
    assert.deepEqual(direct.sort(), callers, "review a new direct call before adding it here")
    for (const name of [...callers, "pre-handoff"]) {
      const text = skill(surface, name)
      const rule = text.indexOf("**Local receipt first**")
      assert.ok(rule > 0, name)
      assert.match(text.slice(rule, rule + 900), /btrain review context --lane <id>\s+--local/, name)
      assert.match(text.slice(rule, rule + 900), /`unblocked`\s+feature is off/, name)
      const call = text.indexOf(".claude/scripts/unblocked-context.sh", text.indexOf("## Workflow"))
      if (name !== "bug-rca" && call > 0) assert.ok(rule < call, name + " states the rule before the call")
    }
  }
})

test("both skill surfaces carry the same local receipt rules", () => {
  for (const name of [...callers, "pre-handoff"]) {
    const [a, b] = surfaces.map(surface => skill(surface, name).match(/\*\*Local receipt first\*\*[\s\S]*?\n\s*\n/)[0])
    assert.equal(a, b, name)
  }
})

test("full, single and forced refreshes never install a disabled provider helper", t => {
  const x = managed(t, { features: "context_scout,skills" })
  for (const args of [[], ["--skill", "context-scout"], ["--skill", "deploy-debug"], ["--force"], ["--skill", "context-scout", "--force"]]) {
    x.ok(["sync-skills", "--repo", x.repo, ...args])
    assert.deepEqual(helpers(x), [], args.join(" "))
  }
})

test("an enabled provider helper still installs, and local edits survive an unforced refresh", t => {
  const x = managed(t, { features: "context_scout,skills,unblocked" })
  x.ok(["sync-skills", "--repo", x.repo, "--skill", "context-scout"])
  assert.deepEqual(helpers(x), ["unblocked-context.sh"])
  const file = join(x.repo, ".btrain/skills/context-scout/SKILL.md")
  writeFileSync(file, "my edits\n")
  x.ok(["sync-skills", "--repo", x.repo, "--skill", "context-scout"])
  assert.equal(readFileSync(file, "utf8"), "my edits\n")
})

test("managed instructions name only the enabled context routes", t => {
  for (const [features, has, not] of [
    ["context_scout", /btrain context attach/, /--unblocked-context/],
    ["unblocked", /--unblocked-context/, /btrain context attach/],
    ["context_scout,unblocked", /btrain context attach[\s\S]*--unblocked-context|--unblocked-context[\s\S]*btrain context attach/, /$^/],
    ["", /context-scout/, /--unblocked-context|btrain context attach/],
  ]) {
    const x = managed(t, { features, storage: "--tracked", off: features.includes("unblocked") ? "" : "unblocked" })
    const text = readFileSync(join(x.repo, "AGENTS.md"), "utf8")
    assert.match(text, has, features)
    assert.doesNotMatch(text, not, features)
  }
  const x = managed(t, { features: "", storage: "--tracked", off: "unblocked" })
  const read = () => readFileSync(join(x.repo, "AGENTS.md"), "utf8")
  x.ok(["features", "enable", "context_scout"])
  assert.match(read(), /btrain context attach/)
  x.ok(["features", "disable", "context_scout"])
  assert.doesNotMatch(read(), /btrain context attach/)
})
