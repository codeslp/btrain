// Spec 025 WS3 step 1 (T016): the listener's two read calls over the
// low-level `callSlack` of spec 024, with paging, the 60-second overlap, and
// the read budget of FR-11.
//
// - `conversations.history` and `conversations.replies` go as GET requests
//   with query parameters (`conversations.replies` takes no JSON body).
// - Each read asks for messages from 60 seconds before its cursor, so a
//   message Slack lists late is still seen; the caller's handled set drops
//   the repeats.
// - A read pages with `cursor` until `has_more` is false. Its messages come
//   back oldest first, or not at all: a read cut short by the budget or an
//   error returns none, so a caller never moves a cursor past messages it did
//   not get. A read the budget cut short keeps its pages and continues on the
//   next call for the same read, so a long backlog still completes; an error
//   drops them.
// - The budget: at most 30 read calls a minute for each channel, and 40 a
//   minute for each method over all channels (Slack counts Tier 3 per method
//   across the workspace). A 429 holds its method for at least its
//   Retry-After, and counts as a deferral rather than an error: it keeps its
//   pages as a budget deferral does, so a caller waits for a later call
//   instead of giving up on the read. Thread reads take turns when the budget
//   is short.
//
// The token goes only to `callSlack`. Imports nothing from core.mjs.

import { callSlack, DEFAULT_CALL_TIMEOUT_MS } from "./client.mjs"
import { compareTs } from "./decide.mjs"

export const READ_OVERLAP_SECONDS = 60
export const CHANNEL_READS_PER_MINUTE = 30
export const METHOD_READS_PER_MINUTE = 40
export const READ_PAGE_LIMIT = 200
// Thread reads leave this many of a channel's reads a minute free, so the
// channel's own read still fits every cycle: one a cycle at the default
// pollSeconds of 10 (FR-11: a channel read comes before thread reads).
export const CHANNEL_READ_RESERVE = 6
const WINDOW_MS = 60_000
// A 429 with no usable Retry-After still holds its method this long.
const MIN_RATE_LIMIT_HOLD_MS = 1_000

const HISTORY = "conversations.history"
const REPLIES = "conversations.replies"

/** `ts` moved back by `seconds`, as a Slack ts ("1700000000.000100"); "" stays "". */
export function overlapTs(ts, seconds = READ_OVERLAP_SECONDS) {
  if (!ts) return ""
  const [whole = "0", fraction = ""] = String(ts).split(".")
  const back = Math.max(0, Number(whole) - seconds)
  return `${back}.${fraction.padEnd(6, "0").slice(0, 6)}`
}

/**
 * What the listener does after a failed read (the plan's "Read errors"):
 * `stop-all` for a token or scope error, `stop-channel` when the channel is
 * gone or the app is not in it, `close-thread` for a thread that is gone, and
 * `skip` (try again next cycle) for everything else.
 */
export function readErrorAction(error) {
  switch (String(error || "")) {
    case "not_authed":
    case "invalid_auth":
    case "token_revoked":
    case "token_expired":
    case "account_inactive":
    case "missing_scope":
    case "not_allowed_token_type":
      return "stop-all"
    case "channel_not_found":
    case "not_in_channel":
    case "is_archived":
      return "stop-channel"
    case "thread_not_found":
      return "close-thread"
    default:
      return "skip"
  }
}

/**
 * The read budget, with an injected clock: sliding one-minute windows for
 * each channel and each method, and a hold for each method after a 429.
 */
export function createReadBudget({ now = Date.now, channelPerMinute = CHANNEL_READS_PER_MINUTE, methodPerMinute = METHOD_READS_PER_MINUTE } = {}) {
  const byChannel = new Map()
  const byMethod = new Map()
  const heldUntil = new Map()

  const recent = (map, key, t) => {
    const kept = (map.get(key) || []).filter((at) => t - at < WINDOW_MS)
    map.set(key, kept)
    return kept
  }

  return {
    /**
     * True when one more `method` call on `channel` fits now, leaving
     * `reserve` of the channel's minute free for other calls.
     */
    allows(channel, method, reserve = 0) {
      const t = now()
      if ((heldUntil.get(method) || 0) > t) return false
      return recent(byChannel, channel, t).length < channelPerMinute - reserve && recent(byMethod, method, t).length < methodPerMinute
    },
    /** Record one call. */
    spend(channel, method) {
      const t = now()
      recent(byChannel, channel, t).push(t)
      recent(byMethod, method, t).push(t)
    },
    /** Hold `method` until at least `retryAfterMs` from now. */
    hold(method, retryAfterMs) {
      const until = now() + Math.max(MIN_RATE_LIMIT_HOLD_MS, Number(retryAfterMs) || 0)
      heldUntil.set(method, Math.max(heldUntil.get(method) || 0, until))
    },
    /** The time `method` is held until, or 0. */
    heldUntil(method) {
      return heldUntil.get(method) || 0
    },
  }
}

// The reader's own signal and one call's, as one. Either alone is already
// that one signal.
function mergeSignals(readerSignal, callSignal) {
  if (!readerSignal) return callSignal
  if (!callSignal) return readerSignal
  return AbortSignal.any([readerSignal, callSignal])
}

/**
 * A reader for one listener. `readChannel` and `readThread` resolve with
 * `{ ok: true, messages }` (oldest first), `{ ok: false, deferred: true }`
 * when the budget has no room or Slack rate-limited the read (a rate limit
 * also carries its `error`), `{ ok: false, cancelled: true }` when a signal
 * ended the read, or `{ ok: false, error, errorClass, action }`.
 * `readThreads` reads a channel's open threads in turns.
 */
export function createReader({
  token,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  budget = createReadBudget({ now }),
  channelReserve = CHANNEL_READ_RESERVE,
  observeRead,
  signal,
} = {}) {
  // Where each channel's thread reads start next time, so every open thread
  // gets its turn when the budget is short.
  const nextTurn = new Map()

  // Reads the budget cut short, by method, channel, thread, and `oldest`: the
  // pages already read and the cursor of the next one. The next call for the
  // same read continues from there, so a read longer than one minute of budget
  // still completes. Each call takes its entry out, so two concurrent calls
  // never share one.
  //
  // `oldest` is part of the key because one thread is read two ways at once: a
  // turn's full snapshot read (no cursor, so no `oldest`) and the cycle's
  // incremental poll (from its reply cursor). Those are different reads, and a
  // page cursor of one means nothing in the other, so their pages are kept
  // apart; shared, each dropped the other's pages and both restarted on page 1
  // for as long as both kept running. They still share one budget: paging is
  // what is independent, not the call allowance.
  const unfinished = new Map()

  // Kept bounded: a thread's incremental poll moves its `oldest` as its reply
  // cursor moves, so entries for the reads it leaves behind are dropped,
  // newest kept. Two is what a thread needs: its snapshot read and its poll.
  const UNFINISHED_PER_READ = 2

  const takeUnfinished = (key, oldest) => {
    const saved = unfinished.get(key)
    if (!saved) return null
    const resume = saved.get(oldest) || null
    saved.delete(oldest)
    if (saved.size === 0) unfinished.delete(key)
    return resume
  }

  const keepUnfinished = (key, oldest, entry) => {
    let saved = unfinished.get(key)
    if (!saved) {
      saved = new Map()
      unfinished.set(key, saved)
    }
    saved.set(oldest, entry)
    // A Map keeps insertion order, and every call takes its entry out before
    // putting it back, so the first key is the one used longest ago.
    while (saved.size > UNFINISHED_PER_READ) saved.delete(saved.keys().next().value)
  }

  // Every page of one read, or nothing. `callSignal` cancels this read alone
  // (a stopped turn's snapshot read, T022); the reader's own `signal` cancels
  // every read it makes.
  const readAll = async (method, channel, args, reserve = 0, callSignal) => {
    const key = `${method}\u0000${channel}\u0000${args.ts || ""}`
    const oldest = args.oldest || ""
    const resume = takeUnfinished(key, oldest)
    const messages = resume ? resume.messages : []
    let cursor = resume ? resume.cursor : ""
    // A cancelled read spends no more of the budget and makes no further call.
    // Its pages are dropped rather than kept for a later resume: the caller
    // that asked for them is gone.
    const cancelled = () => callSignal?.aborted || signal?.aborted
    const CANCELLED = { ok: false, cancelled: true, error: "cancelled", action: "skip" }
    for (;;) {
      if (cancelled()) return CANCELLED
      if (!budget.allows(channel, method, reserve)) {
        if (cursor) keepUnfinished(key, oldest, { cursor, messages })
        return { ok: false, deferred: true }
      }
      budget.spend(channel, method)
      const startedAt = observeRead ? now() : undefined
      const result = await callSlack({
        method,
        token,
        httpMethod: "GET",
        args: { channel, ...args, limit: READ_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
        fetchImpl,
        timeoutMs,
        signal: mergeSignals(signal, callSignal),
      })
      // Observers receive only timing and throttling, never a token or payload.
      if (observeRead) {
        try {
          const limited = result.status === 429 || result.error === "ratelimited"
          Promise.resolve(observeRead(startedAt, limited)).catch(() => {})
        } catch {
          // Optional measurement cannot interrupt the read or its rate-limit hold.
        }
      }
      // The call the abort ended returns a timeout; a cancelled read says so
      // rather than reading like a read that failed on its own.
      if (cancelled()) return CANCELLED
      if (!result.ok) {
        const failure = { ok: false, error: result.error, errorClass: result.errorClass, action: readErrorAction(result.error) }
        if (result.status !== 429 && result.error !== "ratelimited") return failure
        // A rate limit is a wait, not a failure: Slack asked for this read
        // later, not for the caller to give up on it. The method is held for
        // its Retry-After, the pages already read are kept so the next call
        // for this read carries on from its cursor rather than paying for
        // them again, and the caller is told the same `deferred` the budget's
        // own deferral tells it.
        budget.hold(method, result.retryAfterMs)
        if (cursor) keepUnfinished(key, oldest, { cursor, messages })
        return { ...failure, deferred: true }
      }
      const body = result.body || {}
      if (Array.isArray(body.messages)) messages.push(...body.messages)
      cursor = body.has_more ? String(body.response_metadata?.next_cursor || "") : ""
      if (!cursor) break
    }
    messages.sort((left, right) => compareTs(left?.ts, right?.ts))
    return { ok: true, messages }
  }

  const reader = {
    budget,

    /** Top-level messages of `channel` from 60 seconds before `cursorTs`. */
    readChannel(channel, cursorTs = "") {
      const oldest = overlapTs(cursorTs)
      return readAll(HISTORY, channel, oldest ? { oldest } : {})
    },

    /**
     * A thread's messages, parent included, from 60 seconds before `cursorTs`.
     * `signal` cancels this one read: the call in flight is aborted and no
     * further page is read, so a caller that is stopping does not wait out the
     * call timeout.
     */
    readThread(channel, threadTs, cursorTs = "", { signal: callSignal } = {}) {
      const oldest = overlapTs(cursorTs)
      return readAll(REPLIES, channel, { ts: threadTs, ...(oldest ? { oldest } : {}) }, channelReserve, callSignal)
    },

    /**
     * Read `threads` (`[{ threadTs, cursorTs }]`) of one channel, starting
     * after the thread this channel's last turn ended on, until the budget
     * has no room. Resolves with `{ results: [{ threadTs, result }] }`; a
     * thread with no turn this time is not in `results`. `waiting` is the
     * thread the batch stopped on, with the error that deferred it (a 429) or
     * "" when the budget had no room, so a caller can log a rate limit.
     */
    async readThreads(channel, threads = []) {
      const list = Array.isArray(threads) ? threads : []
      const results = []
      let waiting = null
      if (list.length === 0) return { results, waiting }
      const start = (nextTurn.get(channel) || 0) % list.length
      for (let step = 0; step < list.length; step += 1) {
        const index = (start + step) % list.length
        const { threadTs, cursorTs } = list[index]
        const result = await reader.readThread(channel, threadTs, cursorTs)
        // A thread the budget cut short goes first next time.
        nextTurn.set(channel, result.deferred ? index : index + 1)
        if (result.deferred) {
          waiting = { threadTs, error: result.error || "" }
          break
        }
        results.push({ threadTs, result })
        // A token, scope, or channel error ends the batch: no further read of
        // this channel may follow it (the plan's "Read errors").
        if (!result.ok && (result.action === "stop-all" || result.action === "stop-channel")) break
      }
      return { results, waiting }
    },
  }
  return reader
}
