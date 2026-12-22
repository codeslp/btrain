import { valid } from "./storage.mjs"
import { guardedDraft } from "./guarded.mjs"

// The writer supplies a finite transition table. Generate only integer states
// and fixed operators. Labels and prose belong in the private rule map.
export function machineDraft(input) {
  if (input?.schemaVersion === 2) return guardedDraft(input)
  const { states, initial, actions, rules, actors, assumptions, exclusions, bounds } = input
  const words = (values) =>
    Array.isArray(values) && values.length && values.every((x) => typeof x === "string" && x.trim())
  if (
    input.schemaVersion !== 1 ||
    !words(states) ||
    states.length > 256 ||
    new Set(states).size !== states.length ||
    !states.includes(initial) ||
    !words(actors) ||
    !words(assumptions) ||
    !words(exclusions) ||
    typeof bounds !== "string" ||
    !bounds.trim() ||
    !Array.isArray(actions) ||
    !actions.length ||
    actions.length > 512 ||
    !Array.isArray(rules) ||
    !rules.length ||
    rules.length > 12 ||
    input.progress ||
    input.conflicts?.length
  )
    throw Error("Expected a bounded, conflict-free safety machine")
  const edges = new Map()
  for (const action of actions) {
    if (
      !valid(action.id) ||
      edges.has(action.id) ||
      !actors.includes(action.actor) ||
      !states.includes(action.from) ||
      !states.includes(action.to)
    )
      throw Error("Invalid transition")
    edges.set(action.id, action)
  }
  const reachable = new Set([initial])
  for (const state of reachable) for (const edge of actions) if (edge.from === state) reachable.add(edge.to)
  const controls = []
  const invariants = []
  const names = new Set()
  const guards = new Map()
  for (const [i, rule] of rules.entries()) {
    const edge = edges.get(rule.action)
    if (
      !valid(rule.id) ||
      names.has(rule.id) ||
      !edge ||
      guards.has(edge.id) ||
      !reachable.has(edge.from) ||
      !states.includes(rule.forbidden) ||
      reachable.has(rule.forbidden) ||
      typeof rule.observation !== "string" ||
      !rule.observation.trim()
    )
      throw Error("Unreachable example, missing observation or unsafe transition")
    names.add(rule.id)
    const bad = states.indexOf(rule.forbidden)
    const shared = invariants.find((item) => item.bad === bad)
    const invariant = shared?.invariant ?? "Safety" + i
    if (!shared) invariants.push({ invariant, bad })
    const guard =
      "IF enabled" + i + " THEN " + states.indexOf(rule.forbidden) + " ELSE " + states.indexOf(edge.to)
    guards.set(edge.id, guard)
    controls.push({ invariant, replace: ["enabled" + i + " == FALSE", "enabled" + i + " == TRUE"] })
  }
  const next = actions.map((a) => {
    const target = guards.get(a.id) ?? states.indexOf(a.to)
    return "(state = " + states.indexOf(a.from) + " /\\ state' = (" + target + "))"
  })
  next.push("UNCHANGED state")
  const model = [
    "---- MODULE Machine ----",
    "EXTENDS Naturals",
    "VARIABLE state",
    "Init == state = " + states.indexOf(initial),
    ...controls.map((c) => c.replace[0]),
    "Next == " + next.join(" \\/ "),
    ...invariants.map((x) => x.invariant + " == state # " + x.bad),
    "Spec == Init /\\ [][Next]_state",
    "====",
    "",
  ].join("\n")
  const cfg = "SPECIFICATION Spec\n" + invariants.map((c) => "INVARIANT " + c.invariant + "\n").join("")
  return {
    name: "Machine",
    model,
    cfg,
    controls,
    expectedStates: reachable.size,
    mapping: input,
    adapter: rules.map((r, i) => ({
      rule: r.id,
      invariant: controls[i].invariant,
      action: r.action,
      observation: r.observation,
    })),
  }
}
