// A scripted provider with its own accounting store and a movable clock.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ledger, providerPolicy } from "../../src/brain_train/context/budget.mjs"
import { dispatch, providerStatus } from "../../src/brain_train/context/dispatch.mjs"
import { reauthorize, scopesOf } from "../../src/brain_train/context/recovery.mjs"

// Fail closed: a test that forgets its stand-in must never reach a real CLI.
export function tripwire() {
  const bin = mkdtempSync(join(tmpdir(), "scout-tripwire-")), hit = join(bin, "hit")
  writeFileSync(join(bin, "unblocked"), `#!/bin/sh\necho called >> '${hit}'\nexit 42\n`, { mode: 0o755 })
  process.env.PATH = bin + ":" + process.env.PATH
  process.on("exit", () => rmSync(bin, { recursive: true, force: true }))
  return hit
}

export const start = Date.UTC(2027, 0, 15), minute = 60_000, hour = 60 * minute, day = 24 * hour
export const answer = { availability: "available", coverage: "answered", summary: "Prior decision", sources: [{ title: "Decision", url: "https://example.invalid/1", sourceType: "doc" }] }
export const table = extra => ({ context_provider: { mode: "connected", tier: "deep", monthly_calls: "50", ...extra } })

export async function provider(t, settings = {}) {
  const dir = mkdtempSync(join(tmpdir(), "scout-provider-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = ledger(join(dir, "store"))
  await store.create()
  const x = { dir, store, calls: [], at: start, config: table(settings), permitted: true, reply: () => answer }
  x.policy = () => providerPolicy(x.config)
  x.scope = extra => ({ project: "one", investigation: "task", ...extra })
  x.options = extra => ({ store, scope: x.scope(), now: () => x.at, readPolicy: async () => x.policy(), authorize: async () => x.permitted,
    send: async request => { x.calls.push(request.query); return x.reply(request) }, ...extra })
  x.ask = async (query, extra = {}) => (await dispatch([{ operation: "research", query }], x.options(extra)))[0]
  x.status = (extra = {}) => providerStatus(store.read(), { policy: x.policy(), scope: x.scope(extra), operation: "research", now: x.at })
  x.recheck = () => store.transact(state => reauthorize(state.health, scopesOf({ ...x.policy(), project: "one", operation: "research" }), x.at))
  return x
}
