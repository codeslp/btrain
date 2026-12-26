// Spec 029 FR-020: acceptance scenarios that the builder and reviewer never
// see. A failure gives the builder the behavior that failed, not the scenario.

import fs from "node:fs/promises"
import path from "node:path"
import { cleanPath, commandProblem } from "./charter.mjs"

const isText = (value) => typeof value === "string" && value.trim() !== ""
export const hiddenPath = (runDir, feature) => path.join(runDir, "features", feature, "hidden.json")

/**
 * Read `{ "scenarios": [{ "behavior", "command", "files" }] }`. `files` maps a
 * path in the project to the text that is written there before the command runs.
 */
export async function readHidden(file) {
  const { scenarios } = JSON.parse(await fs.readFile(file, "utf8"))
  if (!Array.isArray(scenarios) || !scenarios.length) throw new Error(`${path.basename(file)} needs at least one scenario.`)
  for (const [index, scenario] of scenarios.entries()) {
    const say = (problem) => { throw new Error(`${path.basename(file)}, scenario ${index + 1}: ${problem}.`) }
    if (!isText(scenario?.behavior)) say("behavior is missing")
    const problem = commandProblem(scenario.command)
    if (problem) say(`command ${problem}`)
    for (const [place, body] of Object.entries(scenario.files ?? {})) if (cleanPath(place) !== place || typeof body !== "string") say(`"${place}" is not a plain path with text`)
  }
  return scenarios
}
