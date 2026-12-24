// Spec 030 FR-021: `btrain doctor --test-roles` for a project outside a run.
// Its writers use the owner's own settings, so only its reviewers are tested.

import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { readProjectConfig } from "../core.mjs"
import { listConfiguredAgents, runnerValueOf } from "../review/labs.mjs"
import { describeRole, inTurn, testRole } from "./roles.mjs"

export async function testReviewers(repoRoot, { env = process.env } = {}) {
  const config = await readProjectConfig(repoRoot)
  const runners = new Map(listConfiguredAgents(config).map((agent) => [runnerValueOf(config, agent), agent]))
  runners.delete("")
  runners.delete("notify")
  const { scripts } = await fs.readFile(path.join(repoRoot, "package.json"), "utf8").then(JSON.parse).catch(() => ({})) ?? {}
  const repo = { extra: scripts?.test ? ["npm test"] : [] }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-roles-"))
  try {
    const results = (await inTurn([...runners].filter(([runner]) => runner).map(([runner, agent], index) => () =>
      testRole({ role: "reviewer", agent, runner, repo, dir: path.join(dir, String(index)), env })), 2)).map(describeRole)
    const text = ({ detail, fix }) => `${detail}${fix ? ` ${fix}` : ""}`
    return {
      issues: results.filter(({ status }) => status === "fail").map(text),
      warnings: [
        ...results.filter(({ status }) => status !== "fail").map((result) => `Role test: ${text(result)}`),
        ...(scripts?.test ? [] : ["Role test: this project has no `npm test`, and reviewers outside a factory run cannot run other test tools."]),
      ],
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}
