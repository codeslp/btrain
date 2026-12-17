// WS6. The caller supplies the current channel's authorization and a Slack
// delivery result, never a model-supplied "approved" flag. Operate only on
// decide's private copy of the inbox.
import { isDeepStrictEqual } from "node:util"
import { ERROR_CLASSES, postMessage } from "./client.mjs"
import { checkApprovalMinutes } from "./inbox.mjs"
import { renderProposalMessage, splitModelReply } from "./reply.mjs"
import { runsWithoutApproval } from "./verbs.mjs"

const validTs = ts => typeof ts === "string" && /^[1-9]\d{0,15}\.\d{6}$/.test(ts)
const iso = ms => new Date(ms).toISOString()
const sameThread = (item, input) => item.channel === input.channel && item.thread === input.thread
const lapse = ({ channel, thread }) => ({
  type: "reply", channel, thread, text: "The proposal lapsed. Nothing ran.",
})

function render(raw, { settings, channel }, config) {
  if (!settings?.operator || settings.channel !== channel) return null
  const { approvalMinutes = 15 } = config
  if (checkApprovalMinutes(approvalMinutes)) return null
  const { proposal } = splitModelReply(raw, { channel: settings, approvalMinutes })
  if (!proposal) return null
  const auto = config.repos?.[proposal.repo.path]?.auto
  const needsApproval = !runsWithoutApproval(proposal.verb, auto)
  return { proposal, text: renderProposalMessage(proposal.canonical, { approvalMinutes, needsApproval }) }
}

// Drop a stale pointer without changing another thread's proposal.
export function pendingForThread(state, channel, thread) {
  const current = state.threads[channel + ":" + thread]
  if (!current?.pending) return null
  const proposal = state.proposals[channel + ":" + current.pending]
  if (proposal && proposal.thread === thread && proposal.state === "pending") return proposal
  current.pending = null
  return null
}

export function cancelPending(state, channel, thread) {
  const proposal = pendingForThread(state, channel, thread)
  if (!proposal) return false
  state.threads[channel + ":" + thread].pending = null
  proposal.state = "cancelled"
  return true
}

export function queueProposal(state, input, config, now, compareTs, cancelled) {
  const { channel, thread, sourceTs, raw, settings } = input
  const current = state.threads[channel + ":" + thread]
  if (!current || state.paused || !validTs(sourceTs) || compareTs(sourceTs, thread) < 0 ||
      (current.proposalSource && compareTs(sourceTs, current.proposalSource) <= 0)) return []
  const rendered = render(raw, input, config)
  if (!rendered) return [lapse(input)]
  const { proposal, text } = rendered
  const actions = []
  if (cancelPending(state, channel, thread)) {
    actions.push({ type: "reply", channel, thread, text: cancelled })
  }
  current.proposalSource = sourceTs
  state.outgoing = state.outgoing.filter(item => !item.proposal || !sameThread(item, input))
  state.outgoing.push({
    channel, thread, text, operator: settings.operator, attempts: 0, nextTryAt: iso(now),
    proposal: {
      thread, repo: proposal.repo.path, canonical: proposal.canonical, source: "orchestrator",
      sourceTs, expiresAt: iso(now + config.approvalMinutes * 60000),
    },
  })
  return actions
}

// Recheck authorization and render exactly the queued text before posting
// and again on completion. A stale attempt cannot consume a replacement.
function proposalReady(state, input, config, now) {
  const { item, settings, channel, thread } = input
  if (!item?.proposal || !sameThread(item, input) || state.paused ||
      !state.outgoing.some(row => isDeepStrictEqual(row, item))) return null
  const current = state.threads[channel + ":" + thread]
  const p = item.proposal
  if (!current || current.pending || current.proposalSource !== p.sourceTs ||
      !validTs(p.sourceTs) || p.thread !== thread || p.source !== "orchestrator" ||
      !(Date.parse(item.nextTryAt) <= now && now < Date.parse(p.expiresAt)) ||
      item.operator !== settings?.operator) return null
  const rendered = render(p.canonical, input, config)
  if (!rendered || rendered.text !== item.text || rendered.proposal.repo.path !== p.repo ||
      rendered.proposal.canonical !== p.canonical) return null
  return rendered.proposal
}

export function settleProposal(state, input, config, now, compareTs, accept) {
  const { item, channel, thread, result } = input
  if (!item?.proposal || !sameThread(item, input)) return []
  const index = state.outgoing.findIndex(row => isDeepStrictEqual(row, item))
  if (index < 0) {
    const current = state.threads[channel + ":" + thread]
    return result?.ok && current?.proposalSource &&
      compareTs(current.proposalSource, item.proposal.sourceTs) > 0 ? [lapse(input)] : []
  }
  const proposal = proposalReady(state, input, config, now)
  const [entry] = state.outgoing.splice(index, 1)
  if (!proposal) return [lapse(input)]
  if (result?.ok !== true) {
    const attempts = entry.attempts + 1
    const next = now + Math.max(attempts * 30000, result?.retryAfterMs ?? 0)
    if (result?.transient === true && attempts < 5 && next < Date.parse(entry.proposal.expiresAt)) {
      state.outgoing.push({ ...entry, attempts, nextTryAt: iso(next) })
      return []
    }
    return [lapse(input)]
  }
  const { sourceTs, expiresAt } = entry.proposal
  if (!validTs(result.ts) || compareTs(result.ts, sourceTs) <= 0) return [lapse(input)]
  return accept(state, config, { channel, thread, sourceTs, expiresAt, ts: result.ts, operator: entry.operator, proposal }, now)
}

// Return null when not due. The caller must re-read its scope and inbox,
// pass the original entry plus this result to decide, and persist before
// executing any action. No implicit fetch or access to home credentials.
export async function postQueuedProposal(state, item, { settings, config = {}, now, token, fetchImpl }) {
  if (!item?.proposal || state.paused || Date.parse(item.nextTryAt) > now) return null
  const { channel, thread, text } = item
  if (!proposalReady(state, { item, settings, channel, thread }, config, now)) return { ok: false }
  if (typeof fetchImpl !== "function" || !token) throw new Error("Missing proposal transport")
  const result = await postMessage({ token, fetchImpl, channel, threadTs: thread, text })
  if (result.ok) {
    const { ts, channel: postedChannel } = result.body
    return postedChannel === channel && validTs(ts) ? { ok: true, ts } : { ok: false }
  }
  const transient = [ERROR_CLASSES.TRANSIENT, ERROR_CLASSES.UNKNOWN].includes(result.errorClass)
  return { ok: false, transient, retryAfterMs: result.retryAfterMs }
}
