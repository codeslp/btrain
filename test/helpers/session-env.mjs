// Import this first in a test file that runs btrain or reads its environment.
//
// A dispatched reviewer's shell carries that session's BTRAIN_* variables.
// `npm test` and `btrain review check` clear them; a plain
// `node --test <file>` does not, so fixtures acted as the reviewer of the
// real lane and failed on correct code. ES imports run in order, so importing
// this before btrain's modules clears the variables in time.
import "./git-test-env.mjs"

export const SESSION_VARIABLES = [
  "BTRAIN_AGENT",
  "BRAIN_TRAIN_AGENT",
  "BTRAIN_LANE",
  "BTRAIN_LANE_LOCKED",
  "BTRAIN_REPO",
  "BTRAIN_LOOP_ACTIVE",
  "BTRAIN_PEER_REVIEW",
  "BTRAIN_PEER_REVIEW_ROUND",
  "BTRAIN_VERDICT_DONE_FILE",
]

for (const name of SESSION_VARIABLES) delete process.env[name]
