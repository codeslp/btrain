// Spec 026 T25. Internal trusted host only. No CLI, shared handoff or trace
// receives the choice. These receipts are neither nominations nor deliveries.
import { randomUUID } from "node:crypto"

const question = "What should another project test after this change?"
const choices = Object.freeze(["nothing transferable", "local only", "propose a generic example"])
const actions = new Map([[choices[0], "dismiss"], [choices[1], "local"], [choices[2], "generic"]])

function requireAccess(ok) {
  if (!ok) throw new Error("Lesson prompt unavailable")
}

function matches(policy, source) {
  const paths = policy.lessonPaths
  const categories = policy.lessonCategories
  return (Array.isArray(paths) && paths.some(p => typeof p === "string" && p &&
    (p.endsWith("/") ? source.file.startsWith(p) : source.file === p))) ||
    (Array.isArray(categories) && !!source.category && categories.includes(source.category))
}

export function promptGuard({ root, actor, claim, role, policy, canPrompt, version, signal }, getSource) {
  function check() {
    const p = policy()
    const source = getSource()
    requireAccess(!signal?.aborted && p?.lessonPrompts === true && p.capture === true &&
      ["record", "recall"].includes(p.mode) && p.version === version &&
      Array.isArray(p.destinations) && p.destinations.includes("local") &&
      (!source || matches(p, source)))
  }
  // Policy and destination grants are synchronous, like recall grants.
  // The host must bind the actor to the stated role on this claim.
  return function guard() {
    check()
    const authorized = canPrompt?.({ root, actor, claim, version, role, destination: "local" })
    if (authorized?.then) Promise.resolve(authorized).catch(() => {})
    requireAccess(authorized === true)
    check()
  }
}

export function lessonPrompts({ root, actor, claim, policy, canPrompt, canCapture, location, write, text }) {
  async function offer(options, signal) {
    const { hook } = options
    requireAccess(hook === "pre-handoff" || hook === "reflect")
    const role = hook === "reflect" ? "reviewer" : "writer"
    requireAccess(root && text(actor) && text(claim))
    const version = text(policy?.()?.version)
    let source
    const guard = promptGuard({ root, actor, claim, role, policy, canPrompt, version, signal }, () => source)
    // A prompt timeout must unwind authorization inside the store lock,
    // even if the host never settles its capture permission check.
    const stopped = new Promise(resolve => signal.addEventListener("abort", () => resolve(false), { once: true }))
    async function authorize() {
      guard()
      requireAccess(await Promise.race([canCapture?.(actor, claim), stopped]) === true)
      guard()
    }
    await authorize()
    await location()
    await authorize()
    const change = await options.change(signal)
    guard()
    source = { file: text(change.file), revision: text(change.revision), fingerprint: text(change.fingerprint),
      category: change.category === undefined ? "" : text(change.category) }
    requireAccess(!source.file.startsWith("/") && !source.file.split("/").some(p => ["", ".", "..", ".git"].includes(p)) &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(source.revision) && /^[a-f0-9]{64}$/.test(source.fingerprint))
    guard()

    const update = changeRow => write((_notes, _version, _verify, head, state) => {
      requireAccess(head === source.revision)
      state.prompts ??= []
      requireAccess(Array.isArray(state.prompts))
      const rows = state.prompts.filter(entry => entry.claim === claim)
      requireAccess(rows.length <= 1)
      const row = rows[0] ?? { claim }
      if (!rows.length) state.prompts.push(row)
      return changeRow(row)
    }, "prompt", { guard, authorize })

    if (role === "reviewer") {
      if (options.flag === true) await update(row => {
        requireAccess(!row.flag && row.offer?.actor !== actor)
        row.flag = { actor, source, at: Date.now() }
      })
      return
    }

    // A manual response may fill a skipped offer. It never renders another
    // question, creates a reservation or replaces an existing decision.
    const respond = (choice, id) => update(row => {
      requireAccess(row.offer?.actor === actor && !row.response &&
        (!id || row.offer.id === id) && ["dismiss", "local", "generic"].includes(choice))
      row.response = { actor, source, choice, at: Date.now() }
    })
    if (options.response !== undefined) return respond(options.response)
    requireAccess(typeof options.render === "function")
    const id = await update(row => {
      requireAccess(!row.offer && !row.response && row.flag?.actor !== actor)
      row.offer = { id: randomUUID(), actor, source, at: Date.now() }
      return row.offer.id
    })
    await authorize()
    guard()
    const reply = await options.render(question, choices, signal)
    if (actions.has(reply)) await respond(actions.get(reply), id)
  }

  return async function withLessonPrompt(mandatory, options) {
    const result = await mandatory()
    const controller = new AbortController()
    let timer
    try {
      const ms = options.timeoutMs ?? 1500
      requireAccess(Number.isSafeInteger(ms) && ms > 0 && ms <= 30_000)
      const stop = new Promise(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve() }, ms)
      })
      await Promise.race([offer(options, controller.signal), stop])
    } catch {
      // All prompt failures are private and advisory.
    } finally {
      clearTimeout(timer)
      controller.abort()
    }
    return result
  }
}
