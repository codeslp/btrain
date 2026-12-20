// Spec 025 WS3 (T017, T018) and the plan's "The cycle": the listener. Every
// `pollSeconds`, in order:
//
//   1. Check the lease and the stop flag.
//   2. Collect finished children.
//   3. Unless paused: read each served channel and each open thread inside
//      the read budget, oldest first. For each message, ask decide.mjs what
//      to do, write the state (handled set included), and only then act.
//   4. Expire proposals and close conversations past their time.
//   5. Send replies whose post failed earlier.
//   6. Drain each served repository's spec 024 outbox, also while paused.
//   7. Every sixth cycle, read the registry and the toggles again.
//
// Only operator-typed short commands can launch a CLI child.
// `btrain> pause` writes the pause flag and drops the rest
// of what was read. Removing the flag (`--resume`) moves every channel
// cursor and every open thread's reply cursor to the time of the resume, so
// nothing sent during the pause is handled.
//
// Every state write checks the lease nonce last, synchronously, before the
// rename (inbox.mjs, lease.mjs). A listener whose lease is gone writes
// nothing and acts on nothing. No message text is logged or stored. Lane and
// repository state come only through the reader functions (`readers`), so
// nothing here imports core.mjs.

import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { isFeatureEnabled } from "../repo_mode.mjs"
import { runCommand } from "./commands.mjs"
import { authTest, classifySlackError, ERROR_CLASSES, postMessage } from "./client.mjs"
import { developerLabel, getListenerSettings, servedRepositories } from "./config.mjs"
import { loadSlackCredentials } from "./credentials.mjs"
import { compareTs, decide, slackTsToMs } from "./decide.mjs"
import { parseCanonical, parseOperatorCommand } from "./grammar.mjs"
import { classifyInbound, HEARD, SOURCES } from "./inbound.mjs"
import { checkApprovalMinutes, loadInbox, recordResult, writeInbox } from "./inbox.mjs"
import { PAUSE_FILE, STOP_FILE, consumeStop, isPaused, setPaused, startLeaseTimer, stopRequested, takeLease } from "./lease.mjs"
import { createLoopTracker, pruneLoopLogs } from "./loops.mjs"
import { listenerPilot } from "./listener-pilot.mjs"
import { createReader } from "./read-client.mjs"
import { runProfileCheck, saveVerdict } from "./profile-check.mjs"
import { splitModelReply } from "./reply.mjs"
import { RUN_REPLIES, resolveProfile, runOnce } from "./runner.mjs"
import { buildRunInput, orchestratorHeader, readInstructionText } from "./snapshot.mjs"
import { deliverToTarget, deliveryTarget } from "./target.mjs"

/** The fixed notes of this workstream (FR-1): what is not built yet. */
export const LISTEN_NOTES = Object.freeze({
  profileNotReady: "The orchestrator has not passed its profile check, so it did not run. Commands still work.",
  proposalsNotBuilt: "Proposals from the orchestrator are not built yet, so this one was not posted and nothing ran.",
  commandsNotBuilt: "This command is unavailable. Nothing ran.",
})

const DAY_MS = 24 * 60 * 60 * 1000
// Read the registry and the toggles again every this many cycles (step 7).
export const RELOAD_EVERY_CYCLES = 6
const MAX_OUTGOING_ATTEMPTS = 5
const OUTGOING_BACKOFF_MS = 30_000
// Author fields are logged only when they look like Slack IDs.
const SAFE_FIELD = /^[A-Za-z0-9._-]+$/

function tsOf(ms) {
  return `${Math.floor(ms / 1000)}.${String(Math.floor(ms) % 1000).padStart(3, "0")}000`
}

// A cursor more than 25 hours old moves to 24 hours ago: the handled set
// keeps a ts for 48 hours, so nothing read again is acted on twice. The hour
// of slack keeps a clamped cursor still while a read longer than one minute
// of budget pages from it (read-client resumes a read only for the same
// lower bound).
const CLAMP_SLACK_MS = 60 * 60 * 1000

function clampedCursor(cursor, nowMs) {
  return nowMs - slackTsToMs(cursor) > DAY_MS + CLAMP_SLACK_MS ? tsOf(nowMs - DAY_MS) : cursor
}

function iso(ms) {
  return new Date(ms).toISOString()
}

function field(value) {
  return typeof value === "string" && SAFE_FIELD.test(value) ? value : "-"
}

// What `work` settled as, as a value either way: `{ value }` or `{ error }`.
// Work raced against an abort and lost the race still settles, and its own
// failure is held here rather than left as an unhandled rejection.
function settled(work) {
  return Promise.resolve(work).then((value) => ({ value }), (error) => ({ error }))
}

// The registered repositories of this btrain home, `[{ path, name }]`.
async function readRegistry(home, strict = false) {
  try {
    const registry = JSON.parse(await fs.readFile(path.join(home, "repos.json"), "utf8"))
    if (strict && !Array.isArray(registry?.repos)) throw new Error("Registry unavailable")
    const repos = Array.isArray(registry?.repos) ? registry.repos : []
    return repos.filter((repo) => repo && typeof repo.path === "string" && repo.enabled !== false)
  } catch (error) {
    if (strict) throw error
    return []
  }
}

/**
 * Build a listener for one btrain home. Options: `home`, `fetch`, `env`,
 * `readers` (from slack-readers.mjs: `readConfig`, `readLanes`, `readRoster`;
 * loaded when not given), `cliPath`, `now`, and `log` (one line for each
 * action, never message text). Rejects when the settings are invalid, such
 * as `approvalMinutes` above 24 hours.
 *
 * Returns `{ operator, token, runner, pollSeconds, served, acquire(),
 * cycle(), stop() }`. `cycle()` resolves with `{ status }`: `ok`,
 * `stopped` (the stop flag), or `lost-lease`.
 */
export async function createListener({
  home,
  fetch: fetchImpl = globalThis.fetch,
  env = process.env,
  readers,
  cliPath = "",
  short,
  loopTracker = createLoopTracker(),
  now = Date.now,
  log = () => {},
} = {}) {
  const homeEnv = { ...env, BRAIN_TRAIN_HOME: home }
  const slackDir = path.join(home, "slack")
  const credentials = await loadSlackCredentials({ env: homeEnv })
  const listening = getListenerSettings(credentials.settings)
  const approvalProblem = checkApprovalMinutes(listening.orchestrator.approvalMinutes)
  if (approvalProblem) throw new Error(`slack.json orchestrator: ${approvalProblem}`)
  const reading = readers || (await import("../slack-readers.mjs")).buildSlackReaders({ cliPath })
  const token = credentials.token || ""
  const operator = listening.operator

  let served = []
  let pilot = null
  const pilotRoot = env.BTRAIN_SLACK_PILOT_ROOT
  const singlePilot = () => served.length === 1 && served[0].path === pilotRoot
  const measure = (channel, kind, fields) => {
    if (pilot && channel === served[0].channel && stillMine()) pilot.record(kind, fields)
  }
  const delivered = (channel, ts) => {
    if (pilot && typeof ts === "string" && /^\d+\.\d+$/.test(ts)) measure(channel, "reply", { ms: Math.round(now() - slackTsToMs(ts)) })
  }
  let rosters = new Map()
  const registered = async (requiredRepo) => {
    const repos = []
    for (const repo of await readRegistry(home, Boolean(requiredRepo))) {
      try {
        const config = await reading.readConfig(repo.path)
        if (repo.path === requiredRepo && !config) throw new Error("Missing project settings")
        repos.push({ path: repo.path, name: repo.name, config })
      } catch (error) {
        if (requiredRepo === repo.path) throw error
        // A repository whose config cannot be read is not served this time.
      }
    }
    return repos
  }
  const loadServed = async () => {
    served = servedRepositories(await registered(), credentials.settings)
    if (!singlePilot()) pilot = null
    rosters = new Map()
    for (const repo of served) {
      rosters.set(repo.path, await Promise.resolve().then(() => reading.readRoster?.(repo.path)).catch(() => null) || { laneIds: [], agents: [] })
    }
  }
  await loadServed()
  if (singlePilot() && typeof pilotRoot === "string") {
    pilot = listenerPilot(path.join(pilotRoot, ".btrain", "slack"), pilotRoot, now)
  }

  let botUserId = ""
  if (token) {
    const auth = await authTest({ token, fetchImpl })
    if (auth.ok) botUserId = String(auth.body?.user_id || "")
    else log(`auth.test failed: ${field(auth.error)}`)
  }

  // Threads whose run has ended but whose reply is still queued for a later
  // try, as `channel:thread`. FR-13 lets one answer per thread be in flight:
  // until the reply is delivered the thread stays busy, so the next message
  // waits rather than being answered from a thread without that answer and
  // ahead of it. The queue is in the state file, so a restart finds these
  // waits again (`readState`) rather than starting a second answer.
  const awaitingDelivery = new Map()
  const turnReplyQueued = (outgoing, channel, thread) => outgoing
    .some((item) => item.turnReply && item.channel === channel && item.thread === thread)

  // The state as the file holds it. No run survives the process that started
  // it, so a thread a crash left busy, or with messages queued for a run, is
  // made idle again: its conversation then closes by its age. The one thread
  // left waiting is the one whose answer is still in the outgoing queue: that
  // answer outlives the process, so the wait for it is taken up again.
  const readState = () => {
    const loaded = loadInbox(slackDir)
    if (loaded.error) log(`inbox: ${loaded.error}; starting from an empty state`)
    awaitingDelivery.clear()
    for (const [key, thread] of Object.entries(loaded.state.threads)) {
      const colon = key.indexOf(":")
      const channel = key.slice(0, colon)
      const threadTs = key.slice(colon + 1)
      if (turnReplyQueued(loaded.state.outgoing, channel, threadTs)) {
        // Its messages stay queued too: they are the ones FR-13 holds behind
        // the answer, and the retry's end starts the first of them.
        loaded.state.threads[key] = { ...thread, busy: true }
        awaitingDelivery.set(key, { channel, thread: threadTs })
        log(`conversation ${channel} ${threadTs}: it waits until its queued reply is delivered`)
        continue
      }
      if (thread?.busy || thread?.queued?.length) {
        loaded.state.threads[key] = { ...thread, busy: false, queued: [] }
        log(`conversation ${channel} ${threadTs}: its interrupted turn was dropped`)
      }
    }
    return loaded.state
  }
  let state = readState()
  let lease = null
  let stopTimer = () => {}
  let lost = false
  const commandAbort = new AbortController()
  const loseLease = () => {
    lost = true
    commandAbort.abort()
  }

  // True while this listener may act: its lease file still holds its
  // record. Read synchronously, so nothing runs between the check and the
  // call that follows it.
  const stillMine = () => {
    if (lost) return false
    if (lease && !lease.isMineSync()) loseLease()
    return !lost
  }
  // Every Slack call the listener makes goes through here: its reads, its
  // replies, and the publisher's calls inside deliver. A takeover stops the
  // next call, wherever the await before it was.
  const guardedFetch = (input, init) => (stillMine()
    ? fetchImpl(input, init)
    : Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "LEASE_LOST" } })))
  const reader = createReader({ token, fetchImpl: guardedFetch, now,
    observeRead: pilot ? (at, limited) => { if (stillMine()) pilot?.read(at, limited) } : undefined,
  })
  let cycles = 0
  let readingStopped = false
  const stoppedChannels = new Set()

  const decideConfig = () => ({
    runner: listening.orchestrator.runner,
    approvalMinutes: listening.orchestrator.approvalMinutes,
    conversationMinutes: listening.orchestrator.conversationMinutes,
    maxTurnsPerHour: listening.orchestrator.maxTurnsPerHour,
    repos: Object.fromEntries(served.map((repo) => [repo.path, repo.options])),
  })

  // Write the state, last checking that the lease is still this listener's.
  // False when the lease is gone: nothing was written and nothing may act.
  const persist = (next) => {
    if (lost) return false
    const written = writeInbox(slackDir, next, { beforeRename: () => !lease || lease.isMineSync() })
    if (!written) {
      loseLease()
      return false
    }
    state = next
    return true
  }

  const change = (mutate) => {
    const next = structuredClone(state)
    mutate(next)
    return persist(next)
  }

  // What became of a reply: it went out, it is queued for a later try, or it
  // is gone for good (a dropped reply and a lost lease included).
  const POSTED = Object.freeze({ sent: "sent", queued: "queued", dropped: "dropped" })

  // `turnReply` marks the answer of an orchestrator turn: a queue entry so
  // marked is what a thread's delivery wait is waiting for, across a restart.
  const post = async (channel, thread, text, { turnReply = false, commandRepo, ts } = {}) => {
    const result = await postMessage({ token, fetchImpl: guardedFetch, channel, text, threadTs: thread })
    if (lost) return POSTED.dropped
    if (result.ok) {
      delivered(channel, ts)
      log(`replied in ${channel} ${thread}`)
      return POSTED.sent
    }
    const errorClass = result.errorClass || classifySlackError(result.error)
    if (errorClass === ERROR_CLASSES.TRANSIENT || errorClass === ERROR_CLASSES.UNKNOWN) {
      log(`reply in ${channel} ${thread} failed (${field(result.error)}); it will be tried again`)
      // A queue the lease stopped from being written holds nothing to wait
      // for, so the reply counts as gone rather than as queued.
      return change((next) => next.outgoing.push({ channel, thread, text, attempts: 1, nextTryAt: iso(now() + OUTGOING_BACKOFF_MS), proposal: null, turnReply, ...(pilot && ts && { pilotTs: ts }), ...(commandRepo && { commandRepo, operator }) }))
        ? POSTED.queued
        : POSTED.dropped
    }
    log(`reply in ${channel} ${thread} dropped (${field(result.error)})`)
    return POSTED.dropped
  }

  // WS5. Reconstruct the whole channel, including any newly ambiguous
  // repository names. A change of operator or token requires a restart.
  const commandContext = async ({ repo, channel }, strict = false) => {
    const repos = await registered(strict ? repo : undefined)
    const current = await loadSlackCredentials({ env: homeEnv })
    if (strict && current.reason) throw new Error("Slack settings unavailable")
    if (current.token !== token || getListenerSettings(current.settings).operator !== operator) return null
    const targets = servedRepositories(repos, current.settings).filter(item => item.channel === channel)
    const target = targets.find(item => item.path === repo)
    if (!target) return null
    const config = repos.find(item => item.path === repo).config
    return { target, repos: targets, features: { pr_flow: config.pr_flow?.enabled === true && isFeatureEnabled(config, "pr_flow") } }
  }

  const authorized = async action => {
    const context = await commandContext(action)
    if (!context || (action.verb === "poll-pr" && !context.features.pr_flow)) throw new Error("Command permission changed")
    return context
  }

  // Serialize commands per repository, without blocking the polling cycle.
  // Each tail includes all earlier work and rechecks authority at dispatch.
  const pendingCommands = new Map()
  const finishedCommands = []
  const dispatchCommand = action => runCommand(action, {
    cli: cliPath, env: homeEnv, slackDir, short, signal: commandAbort.signal,
    async read() {
      const roster = await reading.readRoster(action.repo)
      const context = await authorized(action)
      Object.assign(context.target, roster)
      return context
    },
    readLane: async (repo, lane) => (await reading.readLanes(repo, { includeArchived: false })).find(item => item.laneId === lane),
    enteredByPrPoll: reading.enteredByPrPoll,
    authorize: action.verb === "poll-pr" ? authorized : undefined,
    canStart: () => lease && stillMine() && !profileAbort.signal.aborted && !pausedThisCycle &&
      !existsSync(path.join(slackDir, PAUSE_FILE)) && !existsSync(path.join(slackDir, STOP_FILE)),
  }).then(result => finishedCommands.push({ action, result }), () => finishedCommands.push({ action }))

  const startCommand = action => {
    const previous = pendingCommands.get(action.repo) || Promise.resolve()
    const work = previous.then(() => {
      if (!commandAbort.signal.aborted) return dispatchCommand(action)
    }).finally(() => {
      if (pendingCommands.get(action.repo) === work) pendingCommands.delete(action.repo)
    })
    pendingCommands.set(action.repo, work)
  }

  // A restarted listener knows only that the PID disappeared. Never read
  // a stored log path or forward a result to a replacement operator.
  let nextCleanup = 0
  const reapLoops = async () => {
    if (!lease || !stillMine()) return
    const active = []
    const ended = []
    for (const loop of state.loops) {
      if (!Number.isInteger(loop?.pid) || loop.pid <= 0 || loop.pid > 2147483647) {
        // An unprobeable job is not evidence of free capacity. Keep its
        // repository slot until the operator can reconcile the inbox.
        if (typeof loop?.repo === "string" && loop.repo) active.push(loop)
        continue
      }
      const result = await loopTracker.completed(loop)
      if (!result) active.push(loop)
      else ended.push({ loop, result })
    }
    if (active.length !== state.loops.length) {
      // Remove completed jobs, record results and queue delivery together.
      // A restart between persistence and the network call keeps the reply.
      let next = { ...state, loops: active }
      for (const { loop, result } of ended) {
        const { repo, channel, thread, verb, lane, source } = loop
        if (typeof repo !== "string" || !path.isAbsolute(repo) || loop.operator !== operator || !["start", "retry-review"].includes(verb) ||
            !["operator", "orchestrator"].includes(source) || typeof lane !== "string" ||
            (!(verb === "start" && lane === "") && !SAFE_FIELD.test(lane)) ||
            typeof thread !== "string" || !/^\d+\.\d+$/.test(thread)) continue
        const outcome = result.signal ? "failed" : result.code === null ? "unknown" : result.code === 0 ? "ok" : "failed"
        const detail = result.signal ? `signal ${field(result.signal)}` :
          result.code === null ? "exit code unknown" : `exit ${result.code}`
        const text = lane ? `lane ${lane} ${detail}` : detail
        next = recordResult(next, repo, { at: iso(now()), verb, lane, source, outcome, detail })
        next.outgoing.push({ channel, thread, text, loopVerb: verb, attempts: 0, nextTryAt: iso(now()), proposal: null,
          commandRepo: repo, operator })
      }
      if (!stillMine() || !persist(next)) return
      for (const { loop } of ended) loopTracker.forget(loop)
    }
    if (now() >= nextCleanup) {
      nextCleanup = now() + 3600000
      await pruneLoopLogs(slackDir, state.loops, now()).catch(() => log("loop log cleanup failed"))
    }
  }

  const postFinishedCommands = async () => {
    for (const { action, result } of finishedCommands.splice(0)) {
      const { repo, channel, thread, verb, source } = action
      const context = await commandContext(action).catch(() => null)
      if (!lease || !stillMine() || profileAbort.signal.aborted) return
      if (!context) {
        if (result) measure(channel, "command", { verb, outcome: result.code === 0 ? "ok" : "failed" })
        else measure(channel, "command", { verb, outcome: "refused", reason: "permission" })
        continue
      }
      const lane = parseCanonical(action.canonical).values?.lane || ""
      const outcome = result ? (result.code === 0 ? "ok" : "failed") : "refused"
      const detail = result ? [`exit ${result.code}`, result.status].filter(Boolean).join(" ") : "refused"
      if (!persist(recordResult(state, repo, { at: iso(now()), verb, lane, source, outcome, detail }))) return
      measure(channel, "command", { verb, outcome, reason: "other" })
      const text = [verb, field(context.target.name), lane && `lane ${field(lane)}`, detail].filter(Boolean).join(" ")
      await post(channel, thread, text, { commandRepo: repo, ts: action.ts })
    }
  }

  // Carry out decide's actions, in order, after their state was written.
  let pausedThisCycle = false
  const act = async (actions, input) => {
    for (const action of actions) {
      if (!stillMine()) return
      switch (action.type) {
        case "reply":
          if (action.limited) measure(action.channel, "limited")
          if (action.refusedVerb) measure(action.channel, "command", { verb: action.refusedVerb, outcome: "refused", reason: "limit" })
          else if (input?.command?.ok && input.command.verb !== "pause") {
            measure(action.channel, "command", { verb: input.command.verb, outcome: "refused", reason: "stale" })
          }
          await post(action.channel, action.thread, action.text, { ts: action.ts || input?.ts })
          break
        case "command":
          if (cliPath && lease && action.source === "operator" && ["status", "flush", "poll-pr"].includes(action.verb)) {
            startCommand(action)
            break
          }
          log(`command ${field(action.verb)} from ${action.channel} ${action.ts}: unavailable`)
          measure(action.channel, "command", { verb: action.verb, outcome: "refused", reason: "unavailable" })
          await post(action.channel, action.thread, LISTEN_NOTES.commandsNotBuilt, { ts: action.ts })
          break
        case "turn": {
          if (pausedThisCycle || (await isPaused(slackDir))) {
            log(`conversation turn in ${action.channel} ${action.thread}: dropped, the listener is paused`)
            if (!(await finishTurn(action.channel, action.thread))) return
            break
          }
          if (!profile.ok) {
            log(`conversation turn in ${action.channel} ${action.thread}: the profile check has not passed`)
            await post(action.channel, action.thread, LISTEN_NOTES.profileNotReady, { ts: action.ts })
            if (!(await finishTurn(action.channel, action.thread))) return
            break
          }
          startTurn(action)
          break
        }
        case "pause":
          await setPaused(slackDir)
          measure(action.channel, "command", { verb: "pause", outcome: "ok" })
          change((next) => {
            next.paused = iso(now())
          })
          pausedThisCycle = true
          log(`paused by ${action.channel} ${action.thread}`)
          break
        case "ignored": {
          const authors = action.authors || {}
          log(`ignored ${action.channel} ${action.ts}: ${action.reason} (user=${field(authors.user)} app_id=${field(authors.app_id)} bot_id=${field(authors.bot_id)} subtype=${field(authors.subtype)})`)
          break
        }
        default:
          break
      }
    }
  }

  // One message: decide, record, act. Returns false to stop reading this
  // cycle (the lease is gone, or the message paused the listener).
  const handle = async (input) => {
    const { state: next, actions } = decide(state, input, decideConfig(), now())
    const opened = pilot && input.heard?.heard === HEARD.CONVERSATION &&
      !state.threads[`${input.channel}:${input.ts}`] && next.threads[`${input.channel}:${input.ts}`]
    if (!persist(next)) return false
    if (opened) measure(input.channel, "conversation")
    await act(actions, input)
    return !lost && !pausedThisCycle
  }

  const channelContext = (channel) => ({
    repos: served.filter((repo) => repo.channel === channel).map((repo) => ({
      name: repo.name,
      path: repo.path,
      ...(rosters.get(repo.path) || { laneIds: [], agents: [] }),
    })),
  })

  // False when the close `onThread` carried out lost the lease: this listener
  // may read and write nothing more.
  const readFailed = async (result, where, onThread) => {
    log(`read of ${where} failed (${field(result.error)})`)
    if (result.action === "stop-all") readingStopped = true
    else if (result.action === "stop-channel") stoppedChannels.add(where.split(" ")[0])
    else if (result.action === "close-thread" && onThread) return onThread()
    return true
  }

  // A reply sent after an idle conversation expired: it is not answered, and
  // the tick closes the conversation.
  const expiredBefore = (thread, ts) => !thread.busy && !thread.pending
    && slackTsToMs(ts) - slackTsToMs(thread.lastOperatorTs) > listening.orchestrator.conversationMinutes * 60 * 1000

  // A message the cursor's floor excludes: one sent before a resume, which
  // must not be handled even though the read overlap returns it.
  const beforeFloor = (ts, floor) => Boolean(floor) && compareTs(ts, floor) < 0

  const readChannel = async (channel) => {
    let entry = state.channels[channel]
    const nowMs = now()
    if (!entry?.cursor) {
      // A channel with no saved cursor starts at the current time (the read
      // overlap still covers the minute before).
      entry = { cursor: tsOf(nowMs) }
    } else {
      entry = { ...entry, cursor: clampedCursor(entry.cursor, nowMs) }
    }
    // Kept in memory; the cycle's next state write, which checks the lease,
    // saves it.
    state.channels[channel] = entry
    const result = await reader.readChannel(channel, entry.cursor)
    if (result.deferred) {
      // A rate limit defers rather than fails (read-client), and is the one
      // deferral worth a line: the budget's own needs no telling.
      if (result.error) log(`read of ${channel} is waiting (${field(result.error)})`)
      return true
    }
    if (!result.ok) {
      await readFailed(result, channel)
      return true
    }
    const context = channelContext(channel)
    for (const message of result.messages) {
      if (beforeFloor(message?.ts, entry.floor)) continue
      const heard = classifyInbound(message, { operator, botUserId, source: SOURCES.HISTORY })
      const command = heard.heard === HEARD.COMMAND ? parseOperatorCommand(message.text, context) : undefined
      if (compareTs(message.ts, state.channels[channel]?.cursor) > 0) state.channels[channel] = { ...state.channels[channel], cursor: message.ts }
      if (!(await handle({ kind: "message", channel, ts: message.ts, threadTs: "", heard, command }))) return false
    }
    return true
  }

  const readThreads = async (channel) => {
    const prefix = `${channel}:`
    const nowMs = now()
    const open = []
    for (const [key, thread] of Object.entries(state.threads)) {
      if (!key.startsWith(prefix)) continue
      // The same 24-hour floor as a channel's, kept in the state so a long
      // read pages from one lower bound.
      const replyCursor = clampedCursor(thread.replyCursor || thread.lastOperatorTs, nowMs)
      if (replyCursor !== thread.replyCursor) state.threads[key] = { ...thread, replyCursor }
      open.push({ threadTs: key.slice(prefix.length), cursorTs: replyCursor })
    }
    const { results, waiting } = await reader.readThreads(channel, open)
    if (waiting?.error) log(`read of ${channel} ${waiting.threadTs} is waiting (${field(waiting.error)})`)
    const context = channelContext(channel)
    for (const { threadTs, result } of results) {
      const key = `${prefix}${threadTs}`
      if (!result.ok) {
        // A token, scope, or channel error is the batch's last result
        // (read-client stops there), and the cycle reads nothing more of it.
        if (!(await readFailed(result, `${channel} ${threadTs}`, () => closeThread(channel, threadTs)))) return false
        continue
      }
      for (const message of result.messages) {
        const thread = state.threads[key]
        if (!thread) break
        if (beforeFloor(message?.ts, thread.floor)) continue
        if (expiredBefore(thread, message?.ts)) continue
        const heard = classifyInbound(message, { operator, botUserId, source: SOURCES.REPLIES, parentTs: threadTs })
        const command = heard.heard === HEARD.COMMAND ? parseOperatorCommand(message.text, context) : undefined
        if (compareTs(message.ts, thread.replyCursor) > 0) state.threads[key] = { ...thread, replyCursor: message.ts }
        if (!(await handle({ kind: "message", channel, ts: message.ts, threadTs, heard, command }))) return false
      }
    }
    return true
  }

  // After a resume: every cursor moves to now, so nothing sent during the
  // pause is handled, in a channel or in an open thread.
  const resume = () => change((next) => {
    const nowTs = tsOf(now())
    // Every served channel, read before the pause or not: one with no saved
    // cursor would otherwise start at now and reach back a minute.
    const channels = new Set([...Object.keys(next.channels), ...served.map((repo) => repo.channel)])
    for (const channel of channels) next.channels[channel] = { ...next.channels[channel], cursor: nowTs, floor: nowTs }
    for (const key of Object.keys(next.threads)) next.threads[key] = { ...next.threads[key], replyCursor: nowTs, floor: nowTs }
    next.paused = ""
    log("resumed")
  })

  // Only ordinary replies carry an explicit null. Proposal delivery and
  // settlement must recheck authority, even when the retry keys collide.
  const ordinaryReply = item => item?.proposal === null
  const retryOutgoing = async () => {
    const due = state.outgoing.filter((item) => ordinaryReply(item) && Date.parse(item.nextTryAt) <= now())
    for (const item of due) {
      if (!stillMine()) return
      let revoked = false
      let unavailable = false
      let text = item.text
      if (item.commandRepo) {
        try {
          const context = item.operator === operator &&
            await commandContext({ repo: item.commandRepo, channel: item.channel }, true)
          revoked = !context
          if (context && item.loopVerb) text = `${field(item.loopVerb)} ${field(context.target.name)} ${text}`
        } catch {
          // Retry a transient read through the same bounded backoff as a
          // failed post. The exit code is already in the local results.
          unavailable = true
        }
      }
      if (!stillMine()) return
      const result = revoked ? { ok: false, error: "permission-changed" }
        : unavailable ? { ok: false, error: "settings-unavailable" }
        : await postMessage({ token, fetchImpl: guardedFetch, channel: item.channel, text, threadTs: item.thread })
      change((next) => {
        const index = next.outgoing.findIndex((entry) => ordinaryReply(entry) &&
          entry.channel === item.channel && entry.thread === item.thread && entry.text === item.text && entry.nextTryAt === item.nextTryAt &&
          entry.commandRepo === item.commandRepo && entry.loopVerb === item.loopVerb)
        if (index < 0) return
        const attempts = (Number(item.attempts) || 0) + 1
        if (revoked || result.ok || attempts >= MAX_OUTGOING_ATTEMPTS) next.outgoing.splice(index, 1)
        else next.outgoing[index] = { ...item, attempts, nextTryAt: iso(now() + OUTGOING_BACKOFF_MS * attempts) }
      })
      if (result.ok) delivered(item.channel, item.pilotTs)
      log(result.ok ? `replied in ${item.channel} ${item.thread} (retry)` : `retry in ${item.channel} ${item.thread} failed (${field(result.error)})`)
    }
  }

  // Step 6: each served repository's spec 024 outbox, within half the poll
  // interval. Delivery keeps its own pace on the real clock.
  const drainOutboxes = async () => {
    for (const repo of served) {
      if (!stillMine()) return
      try {
        const config = await reading.readConfig(repo.path)
        const target = await deliveryTarget(repo.path, config, { env: homeEnv })
        if (!target.token || !target.channel) continue
        if (!(await fs.stat(target.slackDir).then((stat) => stat.isDirectory(), () => false))) continue
        const summary = await deliverToTarget(target, {
          readLanes: () => reading.readLanes(repo.path),
          fetchImpl: guardedFetch,
          budgetMs: (listening.pollSeconds * 1000) / 2,
        })
        if (summary.sent || summary.cards) log(`outbox of ${repo.name}: sent ${summary.sent}, cards ${summary.cards}`)
      } catch (error) {
        log(`outbox of ${repo.name}: delivery failed (${field(error?.code)})`)
      }
    }
  }

  // Spec 025 FR-15 and T023: the profile check runs every time the listener
  // starts (a model run on the subscription), and its verdict is saved. Only
  // `btrain doctor` reuses a saved verdict, so a failed one recovers once the
  // configuration is fixed.
  // The check runs in the background, so a stalled runner never delays the
  // cycle loop or a stop request; `stop()` cancels it. The model runs only
  // once `profile.ok` is true.
  let profile = { ok: false, reason: "the listener has not started" }
  let profileReady = Promise.resolve()
  const profileAbort = new AbortController()
  const checkProfileAtStart = async () => {
    const runner = listening.orchestrator.runner
    if (!runner) return { ok: false, reason: "the model is off (empty runner)" }
    const resolved = resolveProfile(runner)
    if (!resolved.ok) {
      log(`orchestrator runner has no profile: ${resolved.reason}`)
      return { ok: false, reason: resolved.reason }
    }
    const checked = await runProfileCheck({ runner, env: homeEnv, slackDir, turnSeconds: listening.orchestrator.turnSeconds, log, signal: profileAbort.signal })
    log(`orchestrator profile check ${checked.ok ? "passed" : `did not pass: ${checked.reason}`}`)
    return { ok: checked.ok, reason: checked.reason, cliVersion: checked.cliVersion }
  }

  // Spec 025 T022: orchestrator turns. A turn runs in the background, so the
  // cycle loop keeps reading while a run is in progress; a finished run's
  // reply is posted, and decide is told the turn is done, at the start of the
  // next cycle, under the lease. A reply whose post failed is queued for a
  // retry, and the turn is done only once that queue has settled. `stop()`
  // cancels running turns.
  const label = developerLabel(credentials.settings)
  const running = new Map()
  const finished = []
  let instructionText = null
  // A turn whose thread read was deferred (the budget, a 429, or a transient
  // failure) waits for the next cycle, at most this many times (about five
  // minutes at the default pollSeconds).
  const MAX_INPUT_DEFERRALS = 30
  // What a waiting turn is woken with when `stop()` cancels it, kept apart
  // from the paused/not-paused verdict a cycle wakes it with.
  const ABORTED = Symbol("aborted")
  let cycleWaiters = []
  // A waiting turn is woken by every cycle, paused or not, and is told which
  // it was: a turn woken by a paused cycle is dropped rather than left
  // waiting, and the verdict comes from that cycle, so a pause lifted right
  // after it cannot turn the drop back into a run.
  const nextCycle = () => new Promise((resolve) => cycleWaiters.push(resolve))
  const wakeTurns = (paused) => {
    const waiting = cycleWaiters
    cycleWaiters = []
    for (const resolve of waiting) resolve(paused)
  }

  const finishTurn = async (channel, thread) => {
    const done = decide(state, { kind: "turn-done", channel, thread }, decideConfig(), now())
    if (!persist(done.state)) return false
    await act(done.actions)
    return !lost
  }

  // Close a thread the read says is gone (`thread_not_found`). A thread's
  // `busy` is what holds its run's share of the three, so the run ends before
  // the thread does: it is cancelled and waited for, and only then is the
  // thread removed. Were it removed first, a mention arriving next would see
  // capacity that three live runs still hold and start a fourth. An aborted
  // turn writes nothing and queues no reply (`startTurn`), and an answer it
  // had already finished with, or left queued, goes too: the thread it was
  // for is gone, so no retry can deliver it.
  //
  // Removing the thread is what frees its share of the three, and nothing
  // else will: no run of a thread that is gone can end, so no later
  // `turn-done` is coming for it. The share is handed on here, the way the
  // end of a run hands one on, or a message another thread queued for
  // capacity waits for a cycle that never comes. False when the lease is
  // gone. Capacity is given away only after the state holds the thread's
  // removal, so the count the dispatch reads is the count the file holds.
  const closeThread = async (channel, threadTs) => {
    const key = `${channel}:${threadTs}`
    const turn = running.get(key)
    if (turn) {
      turn.controller.abort()
      // Its own failure is held here rather than left to reject: the turn is
      // being abandoned, and the state write below must still happen.
      await settled(turn.promise)
      log(`conversation turn in ${channel} ${threadTs}: cancelled, the thread is gone`)
    }
    const elsewhere = (item) => item.channel !== channel || item.thread !== threadTs
    const keep = finished.filter(elsewhere)
    finished.length = 0
    finished.push(...keep)
    awaitingDelivery.delete(key)
    const removed = change((next) => {
      delete next.threads[key]
      next.outgoing = next.outgoing.filter(elsewhere)
    })
    if (!removed) return false
    return finishTurn(channel, threadTs)
  }

  // The model's raw reply as posted: the prose (scrubbed, escaped, cut by
  // splitModelReply), a note in place of any proposal (WS6 builds them), and
  // the orchestrator header as the first line.
  const renderTurnReply = (raw, channel) => {
    const split = splitModelReply(raw, { channel: channelContext(channel), approvalMinutes: listening.orchestrator.approvalMinutes })
    if (split.notes.length) measure(channel, "proposal", { state: "malformed" })
    const parts = [split.prose]
    if (split.proposal) parts.push(LISTEN_NOTES.proposalsNotBuilt)
    parts.push(...split.notes)
    const body = parts.filter((part) => typeof part === "string" && part.trim() !== "").join("\n\n")
    return body || RUN_REPLIES.failed
  }

  // The snapshot input of one turn. Every step of it is cancellable: each
  // await races this turn's abort, and the thread read is given the signal
  // itself, so `stop()` ends the call in flight rather than waiting out its
  // call timeout or an unresolved `readLanes`. A cancelled build returns
  // `{ cancelled: true }` and the turn does nothing more with it: no run, no
  // reply, no state write, so nothing of a stopped listener lands late.
  const buildTurnInput = async (action, { signal, aborted }) => {
    const CANCELLED = { input: "", cancelled: true, reason: "" }
    const orAborted = (work) => Promise.race([settled(work), aborted])
    if (instructionText === null) {
      const loaded = await orAborted(readInstructionText())
      if (loaded === ABORTED) return CANCELLED
      if (loaded.error) throw loaded.error
      // Another turn may have loaded it while this one waited.
      instructionText ??= loaded.value
    }
    const fetched = await orAborted(reader.readThread(action.channel, action.thread, "", { signal }))
    if (fetched === ABORTED) return CANCELLED
    if (fetched.error) throw fetched.error
    const read = fetched.value
    // The read itself says it was cancelled: the abort may land in the read
    // before this turn's own `aborted` wins its race.
    if (read.cancelled) return CANCELLED
    // The budget is short, Slack rate-limited the read (a 429 holds the method
    // for its Retry-After), or the read failed in a way the plan answers with
    // `skip`: try again next cycle. None of those is a failure of the turn, so
    // it waits for a later cycle (bounded by MAX_INPUT_DEFERRALS) rather than
    // answering the operator with a failed run and dropping the message it
    // accepted. A thread, channel, or token error is not tried again: the
    // cycle's own read acts on it, and no later read would do better.
    const tryAgainLater = read.deferred || (!read.ok && read.action === "skip")
    if (tryAgainLater) {
      const reason = read.error ? `the thread read is waiting (${field(read.error)})` : "the thread read was deferred"
      return { input: "", deferred: true, reason }
    }
    if (!read.ok) return { input: "", reason: `the thread could not be read (${field(read.error)})` }
    const newest = read.messages.find((item) => item?.ts === action.ts)
    if (!newest) return { input: "", reason: "the operator's message was not in the thread" }
    const repos = []
    for (const repo of served.filter((item) => item.channel === action.channel)) {
      const lanes = await orAborted(reading.readLanes(repo.path))
      if (lanes === ABORTED) return CANCELLED
      if (lanes.error) log(`turn input: the lanes of ${repo.name} could not be read`)
      repos.push({ name: repo.name, path: repo.path, lanes: lanes.error ? [] : lanes.value, results: state.results?.[repo.path] || [] })
    }
    // The abort landed after the last await: no input, so no run starts.
    if (signal?.aborted) return CANCELLED
    return {
      input: buildRunInput({ instruction: instructionText, repos, thread: read.messages, newest, operator, botUserId, label }),
      reason: "",
    }
  }

  const startTurn = (action) => {
    const key = `${action.channel}:${action.thread}`
    const controller = new AbortController()
    const runner = listening.orchestrator.runner
    // Paused while this turn waited on a deferred read: no read, no run, no
    // reply; the thread is freed at the next cycle, as a pause drops the rest
    // of what was read. A turn whose input is already built still finishes.
    const dropWhilePaused = () => {
      // A turn aborted while the pause was read leaves nothing behind: a
      // stopped listener frees no thread and queues no reply.
      if (controller.signal.aborted) return
      log(`conversation turn in ${action.channel} ${action.thread}: dropped, the listener is paused`)
      finished.push({ channel: action.channel, thread: action.thread, text: null })
    }
    const promise = (async () => {
      let text = RUN_REPLIES.failed
      let deferred = false
      const aborted = new Promise((resolve) => controller.signal.addEventListener("abort", () => resolve(ABORTED), { once: true }))
      const cancellable = { signal: controller.signal, aborted }
      try {
        let built = await buildTurnInput(action, cancellable)
        for (let waits = 0; built.deferred; waits += 1) {
          deferred = true
          if (waits >= MAX_INPUT_DEFERRALS) {
            built = { input: "", reason: `the thread read stayed deferred for ${MAX_INPUT_DEFERRALS} cycles` }
            break
          }
          log(`conversation turn in ${action.channel} ${action.thread}: ${built.reason}; waiting for the next cycle`)
          const pausedCycle = await Promise.race([nextCycle(), aborted])
          if (pausedCycle === ABORTED) return
          // The cycle that woke this turn was paused, or a pause landed since:
          // no read, so nothing of the thread is read while paused.
          if (pausedCycle || (await isPaused(slackDir))) return dropWhilePaused()
          built = await buildTurnInput(action, cancellable)
        }
        // `stop()` landed inside the build (a thread read or a lane read):
        // this turn ends here, with nothing run, posted, or written.
        if (built.cancelled) return
        const { input, reason } = built
        // A pause may have landed while the input was built: a turn that
        // waited is dropped at the runner rather than run under the pause.
        if (input && deferred && (await isPaused(slackDir))) return dropWhilePaused()
        if (!input) {
          log(`conversation turn in ${action.channel} ${action.thread}: ${reason}`)
        } else if (!stillMine()) {
          // The lease went while the input was built: this listener may act
          // on nothing more, so no run and no reply.
          log(`conversation turn in ${action.channel} ${action.thread}: the lease is gone; not run`)
          return
        } else if (!profile.ok) {
          // Another turn failed the profile check while this one's input was built.
          log(`conversation turn in ${action.channel} ${action.thread}: the profile check has not passed; not run`)
          text = LISTEN_NOTES.profileNotReady
        } else {
          log(`conversation turn in ${action.channel} ${action.thread}: run started`)
          measure(action.channel, "run")
          const result = await runOnce({ runner, input, turnSeconds: listening.orchestrator.turnSeconds, env: homeEnv, log, signal: controller.signal })
          if (result.outcome === "cancelled") return
          // The lease went while the run was in progress: a listener that may
          // no longer act writes nothing, so the successor's saved verdict and
          // its threads are left as the successor made them.
          if (!stillMine()) {
            log(`conversation turn in ${action.channel} ${action.thread}: the lease is gone; its result was dropped`)
            return
          }
          if (result.profileFailed) {
            // Every run is held to the profile check: a failure stops later
            // runs. The profile is disabled first, so a verdict that cannot be
            // written (a full disk, a read-only home) still stops them.
            const cliVersion = profile.cliVersion || ""
            profile = { ok: false, reason: result.reason, cliVersion }
            try {
              saveVerdict(slackDir, { runner, cliVersion, ok: false, reason: result.reason })
            } catch (error) {
              log(`the failed profile check could not be saved (${field(error?.code || error?.name)})`)
            }
          }
          log(`conversation turn in ${action.channel} ${action.thread}: ${result.outcome}`)
          text = result.outcome === "reply" ? renderTurnReply(result.reply, action.channel) : (result.reply || RUN_REPLIES.failed)
        }
      } catch (error) {
        log(`conversation turn in ${action.channel} ${action.thread}: failed (${field(error?.code || error?.name)})`)
      }
      // A listener without the lease leaves no reply pending either: from the
      // takeover on, the successor owns the thread and the state behind it.
      if (controller.signal.aborted || !stillMine()) return
      finished.push({ channel: action.channel, thread: action.thread, ts: action.ts, text: `${orchestratorHeader(label)}\n${text}` })
    })().finally(() => running.delete(key))
    running.set(key, { controller, promise })
  }

  // Free every thread whose queued reply has settled: the retry delivered it,
  // or gave up on it (retryOutgoing logs which). False when the lease is gone.
  const releaseDeliveredTurns = async () => {
    for (const [key, { channel, thread }] of [...awaitingDelivery]) {
      if (turnReplyQueued(state.outgoing, channel, thread)) continue
      awaitingDelivery.delete(key)
      log(`conversation turn in ${channel} ${thread}: its queued reply has settled`)
      if (!(await finishTurn(channel, thread))) return false
    }
    return true
  }

  const postFinishedTurns = async () => {
    if (!(await releaseDeliveredTurns())) return
    while (finished.length > 0) {
      if (!stillMine()) return
      const item = finished.shift()
      if (item.text !== null && (await post(item.channel, item.thread, item.text, { turnReply: true, ts: item.ts })) === POSTED.queued) {
        log(`conversation turn in ${item.channel} ${item.thread}: the thread waits until its reply is delivered`)
        awaitingDelivery.set(`${item.channel}:${item.thread}`, item)
        continue
      }
      if (!(await finishTurn(item.channel, item.thread))) return
    }
  }

  const listener = {
    operator,
    token,
    runner: listening.orchestrator.runner,
    pollSeconds: listening.pollSeconds,
    get served() {
      return served
    },

    /** Take the lease for this btrain home: `{ ok, reason, holder }`. */
    async acquire() {
      if (!operator) return { ok: false, reason: "no-operator", holder: null }
      const taken = await takeLease(slackDir, { operator })
      if (!taken.lease) return { ok: false, reason: taken.reason, holder: taken.holder }
      lease = taken.lease
      // Another listener may have written the state since this one was built.
      state = readState()
      stopTimer = startLeaseTimer(lease, { onLost: loseLease })
      profile = { ok: false, reason: "the profile check is running" }
      profileReady = checkProfileAtStart()
        .catch((error) => ({ ok: false, reason: `the profile check failed to run (${field(error?.code || error?.message)})` }))
        .then((verdict) => {
          profile = verdict
        })
      return { ok: true, reason: taken.reason, holder: taken.holder }
    },

    /**
     * The profile verdict this listener started with (T023): `{ ok, reason }`.
     * The model runs only when it is ok.
     */
    get profile() {
      return profile
    },

    /** Resolves when every running orchestrator turn has ended (for tests). */
    turnsSettled() {
      return Promise.all([...running.values()].map((turn) => turn.promise))
    },

    commandsSettled() {
      return Promise.all([...pendingCommands.values()])
    },

    /** Resolves when the start-up profile check has finished or was cancelled. */
    get profileReady() {
      return profileReady
    },

    /** One cycle of the plan's seven steps. */
    async cycle() {
      if (lost || (lease && !lease.isMineSync())) {
        loseLease()
        stopTimer()
        return { status: "lost-lease" }
      }
      if (await stopRequested(slackDir)) {
        await consumeStop(slackDir)
        await listener.stop()
        return { status: "stopped" }
      }
      cycles += 1
      pausedThisCycle = false
      await reapLoops()
      await postFinishedCommands()
      await postFinishedTurns()
      if (lost) return { status: "lost-lease" }
      const paused = await isPaused(slackDir)
      // Every cycle wakes the turns waiting on a deferred read, paused or
      // not: a paused cycle wakes them to drop them, so a pause does not
      // leave a turn waiting for a cycle that never comes.
      wakeTurns(paused)
      if (!paused && state.paused && !resume()) return { status: "lost-lease" }
      if (!paused && !readingStopped && token) {
        const channels = [...new Set(served.map((repo) => repo.channel))].filter((channel) => !stoppedChannels.has(channel))
        for (const channel of channels) {
          // A read error takes effect at once: a token or scope error ends
          // all reading, a channel error ends that channel's reads.
          if (!(await readChannel(channel)) || readingStopped) break
          if (stoppedChannels.has(channel)) continue
          if (!(await readThreads(channel)) || readingStopped) break
        }
        if (lost) return { status: "lost-lease" }
      }
      const tick = decide(state, { kind: "tick" }, decideConfig(), now())
      if (!persist(tick.state)) return { status: "lost-lease" }
      await act(tick.actions)
      await retryOutgoing()
      if (lost) return { status: "lost-lease" }
      // A reply the retry just delivered frees its thread in this cycle, so a
      // message waiting behind it is not held for a whole poll interval more.
      if (!(await releaseDeliveredTurns())) return { status: "lost-lease" }
      await drainOutboxes()
      if (lost) return { status: "lost-lease" }
      if (pilot && stillMine()) await pilot.flush().catch(() => {})
      if (cycles % RELOAD_EVERY_CYCLES === 0) await loadServed()
      return { status: "ok", paused: paused || pausedThisCycle }
    },

    /** Stop the lease timer and release the lease. */
    async stop() {
      commandAbort.abort()
      profileAbort.abort()
      for (const turn of running.values()) turn.controller.abort()
      await Promise.all([profileReady, listener.commandsSettled(), ...[...running.values()].map((turn) => turn.promise)])
      stopTimer()
      if (lease && !lost) await lease.release()
      lease = null
    },
  }
  return listener
}
