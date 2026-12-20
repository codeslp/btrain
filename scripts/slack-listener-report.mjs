import { readListenerPilot } from "../src/brain_train/slack/listener-pilot.mjs"
import { slackDirFor } from "../src/brain_train/slack/target.mjs"

try {
  console.log(JSON.stringify(await readListenerPilot(slackDirFor(process.cwd())), null, 2))
} catch (error) {
  console.error(error?.code === "ENOENT" ? "No local listener observations." : "Cannot read a safe, valid listener journal.")
  process.exitCode = 1
}
