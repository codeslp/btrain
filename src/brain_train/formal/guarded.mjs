import { valid } from "./storage.mjs"

// The writer controls data only. The renderer emits fixed operators and
// numeric positions. No source text, identifiers or values become TLA syntax.
const record = (x) => x !== null && typeof x === "object" && !Array.isArray(x)
const text = (x) => typeof x === "string" && x.trim().length > 0
const scalar = (x) => typeof x === "boolean" || Number.isSafeInteger(x) || (text(x) && x.length <= 256)
const list = (xs, check, max) => Array.isArray(xs) && xs.length > 0 && xs.length <= max && xs.every(check)
function fields(value, allowed) {
  if (!record(value) || Object.keys(value).some((k) => !allowed.includes(k)))
    throw Error("Unknown guarded machine field")
}

function validate(input) {
  fields(input, [
    "schemaVersion",
    "actors",
    "variables",
    "initial",
    "actions",
    "rules",
    "bounds",
    "assumptions",
    "exclusions",
    "conflicts",
    "progress",
  ])
  const { actors, variables, actions, rules } = input
  if (
    !list(actors, text, 32) ||
    new Set(actors).size !== actors.length ||
    !record(variables) ||
    !list(Object.keys(variables), valid, 16) ||
    !list(actions, record, 64) ||
    !list(rules, record, 12) ||
    !text(input.bounds) ||
    !list(input.assumptions, text, 64) ||
    !list(input.exclusions, text, 64) ||
    (input.progress !== undefined && input.progress !== false) ||
    (input.conflicts !== undefined && (!Array.isArray(input.conflicts) || input.conflicts.length))
  )
    throw Error("Expected a bounded, conflict-free safety machine")
  for (const domain of Object.values(variables)) {
    if (!list(domain, scalar, 32) || new Set(domain).size !== domain.length) throw Error("Invalid finite domain")
  }
  const names = Object.keys(variables)
  function assignment(values, empty = false) {
    fields(values, names)
    if (!empty && !Object.keys(values).length) throw Error("Empty assignment or forbidden pattern")
    for (const [key, v] of Object.entries(values))
      if (!variables[key].includes(v)) throw Error("Value outside domain of " + key)
  }
  assignment(input.initial)
  if (Object.keys(input.initial).length !== names.length) throw Error("Missing initial values")
  const ids = new Set()
  for (const a of actions) {
    fields(a, ["id", "actor", "when", "set"])
    if (!valid(a.id) || ids.has(a.id) || !actors.includes(a.actor)) throw Error("Invalid action or actor")
    ids.add(a.id)
    assignment(a.when, true)
    assignment(a.set)
  }
  const ruleIds = new Set()
  for (const r of rules) {
    fields(r, ["id", "action", "forbidden", "fault", "observation"])
    if (!valid(r.id) || ruleIds.has(r.id) || !ids.has(r.action) || !text(r.observation))
      throw Error("Invalid safety rule")
    ruleIds.add(r.id)
    assignment(r.forbidden)
    assignment(r.fault)
  }
  return names
}

// Enumerate the reachable states independently of TLC. Keep the shortest
// prefix to a legal example and require a single-step fault for each rule.
function explore(input, names) {
  const { initial, actions, rules } = input
  const matches = (state, pattern) => Object.entries(pattern).every(([key, value]) => state[key] === value)
  const key = (state) => names.map((k) => input.variables[k].indexOf(state[k])).join(",")
  const queue = new Map([[key(initial), { state: initial, path: [] }]])
  const enabled = new Set()
  const examples = new Map()
  for (const { state, path } of queue.values()) {
    const broken = rules.find((r) => matches(state, r.forbidden))
    if (broken) throw Error("Reachable forbidden state for " + broken.id + " via " + JSON.stringify(path))
    for (const action of actions) {
      if (!matches(state, action.when)) continue
      enabled.add(action.id)
      const expected = { ...state, ...action.set }
      const witness = [...path, action.id]
      const next = key(expected)
      if (!queue.has(next)) {
        if (queue.size >= 256) throw Error("More than 256 reachable states")
        queue.set(next, { state: expected, path: witness })
      }
      for (const rule of rules) {
        if (rule.action !== action.id || examples.has(rule.id)) continue
        const counterexample = { ...expected, ...rule.fault }
        if (!matches(counterexample, rule.forbidden)) continue
        if (rules.some((other) => other !== rule && matches(counterexample, other.forbidden))) continue
        examples.set(rule.id, { before: state, witness, expected, counterexample })
      }
    }
  }
  const dead = actions.find((a) => !enabled.has(a.id))
  if (dead) throw Error("Unreachable action " + dead.id)
  for (const rule of rules) if (!examples.has(rule.id)) throw Error("No isolated negative control for " + rule.id)
  return { examples, expectedStates: queue.size }
}

export function guardedDraft(input) {
  const names = validate(input)
  const { examples, expectedStates } = explore(input, names)
  const value = (name, v) => input.variables[name].indexOf(v)
  const tuple = (updates) =>
    "<<" +
    names
      .map((name, i) => (Object.hasOwn(updates, name) ? value(name, updates[name]) : "state[" + (i + 1) + "]"))
      .join(", ") +
    ">>"
  const predicate = (pattern) =>
    Object.entries(pattern)
      .map(([name, v]) => "state[" + (names.indexOf(name) + 1) + "] = " + value(name, v))
      .join(" /\\ ") || "TRUE"
  const controls = input.rules.map((rule, i) => ({
    invariant: "Safety" + i,
    replace: ["Fault" + i + " == FALSE", "Fault" + i + " == TRUE"],
  }))
  const adapter = input.rules.map((rule, i) => ({
    rule: rule.id,
    invariant: controls[i].invariant,
    action: rule.action,
    observation: rule.observation,
    ...examples.get(rule.id),
  }))
  const steps = input.actions.map((action, index) => {
    let effect = tuple(action.set)
    // Mutate only the witnessed transition. Other interleavings keep their
    // original guards and effects, even for rules sharing an action.
    for (const [i, example] of adapter.entries()) {
      if (example.action !== action.id) continue
      const guard = `Fault${i} /\\ state = ${tuple(example.before)}`
      effect = `IF ${guard} THEN ${tuple(example.counterexample)} ELSE (${effect})`
    }
    return "Step" + index + " == (" + predicate(action.when) + ") /\\ state' = (" + effect + ")"
  })
  const model = [
    "---- MODULE Machine ----",
    "EXTENDS Naturals",
    "VARIABLE state",
    "Init == state = " + tuple(input.initial),
    ...controls.map((c) => c.replace[0]),
    ...steps,
    "Next == " + steps.map((_, i) => "Step" + i).join(" \\/ ") + " \\/ UNCHANGED state",
    ...input.rules.map((rule, i) => controls[i].invariant + " == ~(" + predicate(rule.forbidden) + ")"),
    "Spec == Init /\\ [][Next]_state",
    "====",
    "",
  ].join("\n")
  const cfg = "SPECIFICATION Spec\n" + controls.map((c) => "INVARIANT " + c.invariant + "\n").join("")
  return { name: "Machine", model, cfg, controls, expectedStates, mapping: input, adapter }
}
