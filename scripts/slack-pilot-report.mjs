// Read the current repository's local measurements without loading credentials.
import { readPilot } from "../src/brain_train/slack/pilot.mjs"
import { slackDirFor } from "../src/brain_train/slack/target.mjs"

try {
  const report = await readPilot(slackDirFor(process.cwd()))
  console.log(JSON.stringify(report, null, 2))
} catch (error) {
  console.error(error?.code === "ENOENT" ? "No local pilot observations." : "Cannot read a safe, valid local pilot journal.")
  process.exitCode = 1
}
