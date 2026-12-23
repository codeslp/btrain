// A dispatched reviewer's first verdict command is final, so a command run
// only to see whether it works must not count. A verdict states what was
// decided (`--summary`) and which commit was read (`--reviewed-head`). A
// command missing either records nothing and is told what to run instead.

const MIN_HEAD_PREFIX = 7

const text = (value) => (typeof value === "string" ? value.trim() : "")

/** The flag a verdict on this head needs, or "" when no head is pinned. */
export function reviewedHeadFlag(reviewHead) {
  const head = text(reviewHead).toLowerCase()
  return head ? `--reviewed-head ${head}` : ""
}

/** The approval command btrain shows the reviewer of this handoff. */
export function reviewerResolveCommand({ reviewHead = "" }, laneId = "") {
  return ["btrain handoff resolve", laneId && `--lane ${laneId}`, reviewedHeadFlag(reviewHead), '--summary "..."']
    .filter(Boolean).join(" ")
}

/** Why this verdict command is not a deliberate verdict, or null. */
export function verdictIntentProblem({ subcommand, options, laneId = "", reviewHead = "" }) {
  const head = text(reviewHead).toLowerCase()
  const named = text(options["reviewed-head"]).toLowerCase()
  const reasons = []
  if (!text(options.summary)) reasons.push("It has no --summary of what was checked and decided.")
  if (head && !named) {
    reasons.push("It does not name the reviewed commit with --reviewed-head.")
  } else if (head && (named.length < MIN_HEAD_PREFIX || !head.startsWith(named))) {
    reasons.push(`--reviewed-head ${named} is not the commit under review.`)
  }
  if (reasons.length === 0) return null
  const command = ["btrain handoff", subcommand, laneId && `--lane ${laneId}`, reviewedHeadFlag(head),
    subcommand === "request-changes" && "--reason-code <code>", '--summary "<what you checked and decided>"']
  return {
    message: "No verdict was recorded.",
    reason: `${reasons.join(" ")} A verdict is final, so an incomplete one is not counted.`,
    fix: `Finish the review, then run: ${command.filter(Boolean).join(" ")}`,
  }
}
