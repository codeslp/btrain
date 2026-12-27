// Spec 026 D. Internal API for trusted callers. Actor, claim and current
// owner policy come from the caller, never from worker-provided note text.
import { dispositionKey } from "./lesson-report.mjs"
import { lessonReconciliation } from "./lesson-reconcile.mjs"
import { independent, nominationRow, outcomeId } from "./lesson-outcomes.mjs"
import { lessonPrompts, promptGuard } from "./lesson-prompts.mjs"
import fs from "node:fs/promises"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { execFile } from "node:child_process"
import { withFileLock } from "../core.mjs"
import { resolveStateRoot } from "../worktree.mjs"

const exec = promisify(execFile)
const digest = bytes => createHash("sha256").update(bytes).digest("hex")
const token = ({ id, version }) => ({ id, version })
function requireValid(ok) {
  if (!ok) throw new Error("Lesson unavailable or authorization changed")
}
function text(value, limit = 256) {
  requireValid(typeof value === "string" && value.trim() && Buffer.byteLength(value) <= limit && !/[\p{Cc}\p{Cf}]/u.test(value))
  return value
}

export function lessonStore({ root, actor, claim, policy, canCapture, canPrompt, canVerify, canPurge, canRecall, workOutcome,
  canReport, historyVersion, scanChanges, localReceipt } = {}) {
  const eventKeyOf = n => digest(JSON.stringify([n.source, n.trigger, n.task, n.observation, n.check, n.recheck]))
  const tickets = new WeakMap()
  const references = new WeakMap()
  const git = async (...args) => (await exec("git", args, { cwd: root, encoding: "buffer" })).stdout
  async function location() {
    requireValid(root && actor && claim)
    const state = resolveStateRoot(await fs.realpath(root))
    const common = path.join(state, ".git")
    requireValid((await fs.lstat(common)).isDirectory())
    const actual = (await git("rev-parse", "--path-format=absolute", "--git-common-dir")).toString().trim()
    requireValid(await fs.realpath(actual) === common)
    const dir = path.join(common, "btrain-lessons")
    return { dir, file: path.join(dir, "records.json") }
  }

  const currentHead = async () => (await git("rev-parse", "--verify", "HEAD^{commit}")).toString().trim()

  async function compatible({ file, revision, fingerprint }, head) {
    requireValid(/^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(revision))
    requireValid(!path.isAbsolute(file) && !file.split("/").some(part => ["", ".", "..", ".git"].includes(part)))
    try {
      await git("merge-base", "--is-ancestor", revision, head)
    } catch (error) {
      if (error.code === 1) return false
      throw error
    }
    if (!await workingCopyMatches({ file, fingerprint })) return false
    // A missing executable or unreadable Git object makes eligibility unknown.
    return digest(await git("show", revision + ":" + file)) === fingerprint
      && digest(await git("show", head + ":" + file)) === fingerprint
  }

  async function workingCopyMatches({ file, fingerprint }) {
    const absolute = path.resolve(await fs.realpath(root), file)
    try {
      if (await fs.realpath(absolute) !== absolute) return false
      requireValid((await fs.stat(absolute)).size <= 1024 * 1024)
      return digest(await fs.readFile(absolute)) === fingerprint
    } catch (error) {
      if (error.code === "ENOENT") return false
      throw error
    }
  }

  async function read({ dir, file }, purge = false) {
    requireValid((await fs.lstat(dir)).isDirectory())
    const stat = await fs.lstat(file)
    requireValid(stat.isFile() && stat.nlink === 1)
    if (purge) return { schema: 1, store: randomUUID(), notes: [] }
    requireValid(stat.size <= 4 * 1024 * 1024)
    const state = JSON.parse(await fs.readFile(file, "utf8"))
    requireValid(state.schema === 1 && state.store && Array.isArray(state.notes))
    return state
  }

  // Explicit removal is authorized by the author or purge capability,
  // independently of opt-in. Disabled stores never accept new evidence.
  async function write(update, operation = "review", prompt) {
    const allowed = async () => {
      if (["withdraw", "reject", "suspend"].includes(operation)) return null
      if (operation === "purge") {
        requireValid(await canPurge?.(actor) === true)
        return null
      }
      requireValid(root && actor && claim)
      const captureVersion = () => {
        const p = policy?.()
        requireValid(p?.capture === true && ["record", "recall"].includes(p.mode))
        return text(p.version)
      }
      const version = captureVersion()
      if (operation === "capture") {
        prompt?.guard()
        requireValid(await canCapture?.(actor, claim) === true && captureVersion() === version)
      }
      if (prompt) await prompt.authorize()
      return version
    }
    const version = await allowed()
    const loc = await location()
    prompt?.guard()
    await fs.mkdir(loc.dir, { recursive: true, mode: 0o700 })
    requireValid((await fs.lstat(loc.dir)).isDirectory())
    return withFileLock(loc.file + ".lock", async () => {
      if (prompt) requireValid(await allowed() === version)
      const state = await read(loc, operation === "purge").catch(error => {
        if (error.code !== "ENOENT") throw error
        return { schema: 1, store: randomUUID(), notes: [] }
      })
      // Authority callbacks run under the lock and must not re-enter the store.
      let reviewClaim
      const checkReviewer = async origin => {
        reviewClaim = text(origin)
        requireValid(await canVerify?.(actor, reviewClaim) === true)
      }
      // Withdrawal and purge must still work with an unborn HEAD.
      const head = version === null ? null : await currentHead()
      let validate
      const result = await update(state.notes, version, checkReviewer, head, state, fn => { validate = fn })
      const tmp = loc.file + "." + randomUUID()
      const json = JSON.stringify(state)
      requireValid(Buffer.byteLength(json) <= 4 * 1024 * 1024)
      try {
        await fs.writeFile(tmp, json, { flag: "wx", mode: 0o600 })
        // A killed holder can leave a complete copy behind. Only the current
        // lock holder stages writes, and only these UUID names belong to us.
        for (const name of await fs.readdir(loc.dir)) {
          if (name !== path.basename(tmp) && /^records\.json\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(name)) {
            await fs.unlink(path.join(loc.dir, name))
          }
        }
        if (reviewClaim) await checkReviewer(reviewClaim)
        if (head) requireValid(await currentHead() === head)
        requireValid(await allowed() === version)
        validate?.()
        await fs.rename(tmp, loc.file)
      } finally {
        await fs.rm(tmp, { force: true })
      }
      return result
    }, { timeoutMs: prompt ? 500 : 30_000 })
  }

  function pointerLine(note) {
    return note.trigger + ": " + note.check + " (" + note.source.file + "@" + note.source.revision.slice(0, 12) + ")"
  }

  const prove = (origin, source) => outcomeId(workOutcome, root, origin, source, text, requireValid)
  function recheck(note) {
    if (Object.hasOwn(note, "outcomeId")) {
      requireValid(prove(note.claim, note.source) === note.outcomeId && note.expires > Date.now())
    }
  }

  const propose = input => capture(input, null)
  async function nominateVerified(input, role) {
    requireValid(["writer", "reviewer"].includes(role) && text(actor) && text(claim))
    return capture(input, role)
  }

  async function capture(input, role) {
    const { source, trigger, task, check, observation, recheck, expires } = structuredClone(input)
    const evidence = { file: text(source.file), revision: text(source.revision), fingerprint: text(source.fingerprint) }
    let receipt
    const guard = role && promptGuard({ root, actor, claim, policy, canPrompt, role,
      version: text(policy?.()?.version) }, () => receipt)
    return write(async (notes, version, _checkReviewer, head, state, beforePublish) => {
      let row, proof
      if (role) {
        requireValid(head === evidence.revision)
        const binding = nominationRow(state, claim, role, actor, evidence, requireValid)
        row = binding.row
        receipt = binding.source
        guard()
        proof = prove(claim, evidence)
        beforePublish(() => {
          requireValid(prove(claim, evidence) === proof && expires > Date.now())
          guard()
        })
      } else {
        // Direct FR-8 callers cannot downgrade a prompt receipt.
        requireValid(!state.prompts?.some(entry => entry.claim === claim))
      }
      requireValid(Number.isSafeInteger(expires) && expires > Date.now() && await compatible(evidence, head))
      requireValid(Buffer.byteLength(pointerLine({ trigger: text(trigger), check: text(check), source: evidence })) <= 150)
      const eventKey = eventKeyOf({ source: evidence, trigger, task: text(task), observation: text(observation, 1024),
        check, recheck: text(recheck) })
      const key = digest(JSON.stringify([eventKey, claim]))
      const index = notes.findIndex(n => n.key === key)
      const duplicate = notes[index]
      if (row?.nomination) {
        requireValid(duplicate?.id === row.nomination && (["draft", "verified"].includes(duplicate.status) ||
          (duplicate.status === "superseded" && duplicate.approvedClaim === claim && duplicate.expires <= Date.now())))
        if (duplicate.expires > Date.now()) {
          requireValid(duplicate.outcomeId === proof && duplicate.policy === version)
          return token(duplicate)
        }
        requireValid(duplicate.actor === actor)
      } else if (duplicate) {
        requireValid(!role && !Object.hasOwn(duplicate, "outcomeId"))
        requireValid(duplicate.status !== "rejected" && (duplicate.actor === actor || duplicate.status === "verified"))
        if (duplicate.expires > Date.now()) return token(duplicate)
        requireValid(duplicate.actor === actor)
      }
      // Expiration permits a new nomination, never an extension of approval.
      const note = { id: duplicate?.id ?? randomUUID(), version: (duplicate?.version ?? 0) + 1,
        status: "draft", actor, claim, policy: version,
        key, source: evidence, trigger, task, check, observation, recheck, expires, created: Date.now() }
      if (row) {
        note.outcomeId = proof
        row.nomination = note.id
      }
      if (duplicate) notes[index] = note
      else notes.push(note)
      return token(note)
    }, "capture", role ? { guard, authorize: guard } : undefined)
  }

  async function change(ref, action, successor) {
    requireValid(["verify", "reject", "replace", "suspend", "withdraw"].includes(action))
    return write(async (notes, version, checkReviewer, head, state, beforePublish) => {
      const idx = notes.findIndex(n => n.id === ref.id && n.version === ref.version)
      const note = notes[idx]
      const recalled = note?.status === "verified" && action === "withdraw"
      requireValid(note?.source && (note.claim === claim || recalled))
      if (!(actor === note.actor && ["withdraw", "suspend"].includes(action))) {
        requireValid(actor.toLowerCase() !== note.actor.toLowerCase())
        await checkReviewer(note.claim)
      }
      const next = { id: note.id, version: note.version + 1, updated: Date.now(), by: actor }
      if (action === "withdraw" || action === "reject") {
        next.dispositionKey = dispositionKey(state.store, note.claim, note.id)
        notes[idx] = action === "withdraw" ? { ...next, status: "withdrawn" } : { ...next, status: "rejected", key: note.key }
      } else if (action === "replace") {
        const replacement = notes.find(n => n.id === successor?.id && n.version === successor.version)
        requireValid(replacement?.status === "verified" &&
          replacement.id !== note.id && replacement.policy === version && replacement.expires > Date.now() &&
          await compatible(replacement.source, head))
        beforePublish(() => recheck(replacement))
        // A duplicate approval is scoped to this claim and exact canonical version.
        requireValid(replacement.claim === claim || notes.some(n =>
          n.approvedClaim === claim && n.successor === replacement.id &&
          n.successorVersion === replacement.version && n.expires > Date.now()))
        notes[idx] = { ...next, status: "superseded", successor: replacement.id }
      } else if (action === "suspend") {
        Object.assign(note, next, { status: "suspended" })
      } else {
        requireValid(action === "verify" && ["draft", "suspended"].includes(note.status) &&
          note.expires > Date.now() && await compatible(note.source, head))
        if (Object.hasOwn(note, "outcomeId")) {
          requireValid(independent(state.prompts?.find(r => r.claim === claim && r.nomination === note.id), actor))
          recheck(note)
          beforePublish(() => recheck(note))
        }
        // Drafts are private to a claim. Deduplicate only at publication and
        // keep contrary advice distinct so conflicting observations abstain.
        const eventKey = eventKeyOf(note)
        const existing = notes.find(n => n.status === "verified" && n.policy === version &&
          n.eventKey === eventKey && n.expires > Date.now())
        if (existing) {
          // Work IDs identify claim-specific proof, not the shared event.
          beforePublish(() => {
            recheck(note)
            recheck(existing)
          })
          notes[idx] = { ...next, status: "superseded", successor: existing.id,
            successorVersion: existing.version, approvedClaim: claim, expires: Math.min(note.expires, existing.expires) }
          // Keep only the identity needed for renewal, never the duplicate text.
          if (Object.hasOwn(note, "outcomeId")) {
            Object.assign(notes[idx], { key: note.key, actor: note.actor, proofId: note.outcomeId })
          }
          return token(existing)
        }
        Object.assign(note, next, { status: "verified", policy: version, eventKey })
      }
      return token(next)
    }, action)
  }

  // The host supplies the receiving claim and classifies the exact file
  // under its current owner policy. A destination grant alone is insufficient.
  function recallVersion(query) {
    requireValid(root && actor && claim)
    const p = policy?.()
    requireValid(p?.mode === "recall" && p.recall === true && Array.isArray(p.destinations)
      && p.destinations.includes(text(query.destination)) && Number.isSafeInteger(query.budget) && query.budget > 0)
    return text(p.version)
  }

  function authorize(query) {
    const version = recallVersion(query)
    // Recall must be synchronous at delivery. An asynchronous predicate
    // cannot authorize a send and its failure must not crash the baseline.
    const permitted = canRecall?.({ root, actor, claim, version, query })
    if (typeof permitted?.then === "function") Promise.resolve(permitted).catch(() => {})
    requireValid(permitted === true && recallVersion(query) === version)
    return version
  }

  async function select(query) {
    const version = authorize(query)
    const loc = await location()
    const state = await read(loc)
    const head = await currentHead()
    let note
    for (const candidate of state.notes) {
      if (candidate.status !== "verified" || candidate.policy !== version || candidate.task !== query.task ||
          candidate.trigger !== query.trigger || candidate.source.file !== query.file ||
          !(candidate.expires > Date.now()) || !await compatible(candidate.source, head)) continue
      requireValid(!note)
      note = candidate
    }
    requireValid(note)
    const fresh = await read(loc)
    requireValid(await currentHead() === head && await workingCopyMatches(note.source))
    // A new competing note also invalidates this selection.
    requireValid(JSON.stringify(state) === JSON.stringify(fresh))
    return note
  }

  // Prepare only when the destination is ready. The callback owns the
  // mandatory prompt, receives optional data separately and runs exactly once.
  // Do not log the pointer or persist it in a task envelope or trace.
  async function dispatch(request, send, detail) {
    // Only omission requests a pointer. Forwarding an abstention must
    // never silently turn a detail request into a fresh lookup.
    const expanding = arguments.length >= 3
    const saved = tickets.get(detail)
    tickets.delete(detail)
    let result = null
    try {
      const { trigger, file, task, destination, budget } = request
      const query = Object.freeze({ trigger: text(trigger), file: text(file), task: text(task),
        destination: text(destination), budget })
      if (expanding) requireValid(saved && saved.destination === destination)
      const note = await select(query)
      recheck(note)
      requireValid(authorize(query) === note.policy && note.expires > Date.now())
      if (expanding) {
        requireValid(note.id === saved.id && note.version === saved.version && Buffer.byteLength(note.observation) <= budget)
        result = note.observation
      } else {
        const line = pointerLine(note)
        // UTF-8 byte count bounds the token count for byte-level tokenizers.
        requireValid(Buffer.byteLength(line) <= Math.min(150, budget))
        result = Object.freeze({ text: line })
        references.set(result, token(note))
        tickets.set(result, { ...token(note), destination })
      }
    } catch { /* Unavailable or unauthorized evidence leaves the baseline intact. */ }
    return send(result)
  }

  const lookup = query => dispatch(query, pointer => pointer)
  const expand = (pointer, query) => dispatch(query, value => value, pointer)

  async function withdraw(pointer) {
    const ref = references.get(pointer)
    requireValid(ref)
    return change(ref, "withdraw")
  }

  // No persistent retrieval index. Every selection rebuilds its eligible
  // set from the source of truth, so there is no second copy to invalidate.
  async function purge() {
    return write(async notes => {
      notes.push({ id: randomUUID(), version: 1, status: "purged", by: actor, updated: Date.now() })
    }, "purge")
  }
  const withLessonPrompt = lessonPrompts({ root, actor, claim, policy, canPrompt, canCapture, location, write, text })
  async function snapshot(guard, project) {
    const loc = await location()
    guard()
    return withFileLock(loc.file + ".lock", async () => {
      guard()
      const state = await read(loc)
      guard()
      const report = project(state)
      // A host callback or external replacement may invalidate the snapshot.
      guard()
      requireValid(JSON.stringify(await read(loc)) === JSON.stringify(state))
      guard()
      return report
    }, { timeoutMs: 500 })
  }
  const { reconcileLessons, reportLessons } = lessonReconciliation({ root, actor, claim, policy, canReport,
    historyVersion, scanChanges, write, text, snapshot, recheck, localReceipt })
  return { reportLessons, reconcileLessons, propose, nominateVerified, change, lookup, expand, dispatch, withdraw, purge, withLessonPrompt }
}
