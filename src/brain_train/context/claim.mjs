// Claim eligibility that needs no lock. The claim itself repeats these checks
// under its lock, because another agent can claim during research.
const normalize = task => String(task).trim().replace(/\s+/g, " ").toLowerCase()

export function findDuplicateTask(laneStates, { laneId, task, taskKey, isActive }) {
  const title = normalize(task)
  const duplicate = laneStates.find(state => state._laneId !== laneId && isActive(state.status) &&
    (taskKey && state.taskKey ? state.taskKey === taskKey : normalize(state.task) === title))
  return duplicate && {
    message: `This task is already active in lane ${duplicate._laneId}.`,
    fix: `Coordinate with ${duplicate.owner || "the lane owner"} or check btrain handoff --lane ${duplicate._laneId}.`,
  }
}

export function claimRefusal(laneStates, { lane, files, ...claim }) {
  const duplicate = findDuplicateTask(laneStates, { ...claim, laneId: lane })
  if (duplicate) return duplicate
  const target = laneStates.find(state => state._laneId === lane)
  if (target && !["idle", "resolved"].includes(target.status)) {
    return { message: `Lane ${lane} is already \`${target.status}\`.`, fix: "Omit --lane to claim different work in another lane." }
  }
  if (!files.length) return { message: "This claim requires --files.", fix: "Pass the working set with --files before starting research." }
}
