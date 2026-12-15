// Spec 023 FR-9. The current claim, including prior owners, defines the author set.
import { authorLabs, LAB_LABEL } from "./labs.mjs"
import { getReviewPolicy, stripTomlComment } from "./review-config.mjs"

export function botLab(raw) {
  if (typeof raw !== "string") return ""
  const value = raw.trim()
  const quoted = /^(['"])([^'"]*)\1\s*(?:#.*)?$/.exec(value)
  const parsed = quoted ? quoted[2] : stripTomlComment(value)
  const lab = typeof parsed === "string" ? parsed.trim().toLowerCase() : ""
  return LAB_LABEL.test(lab) ? lab : ""
}

export function outsideBots(bots, labs) {
  return Object.keys(bots).filter(id => {
    const lab = botLab(bots[id]?.lab)
    return id !== "__proto__" && lab && !labs.includes(lab)
  })
}

export function routeBots(config, normalized, owner, events) {
  const current = events.slice(Math.max(0, events.findLastIndex(event => event.type === "claim")))
  const authors = [owner, ...current.map(event => event.after?.owner)].filter(Boolean)
  const { labs } = authorLabs(authors, config)
  const outside = outsideBots(normalized.bots, labs)
  const required = normalized.requiredBots
  const first = required.find(id => outside.includes(id)) || outside[0]
  return { ...normalized, outside,
    initialBots: [...new Set([...required, ...(first ? [first] : [])])],
    botPendingTimeoutMs: getReviewPolicy(config).botPendingTimeoutMs }
}

// Only an explicit request starts a timer. A later retry on the same head
// restarts its window. Silence can never substitute for approval.
export function nextBotAction(flow, receipts, now) {
  const last = new Map()
  for (const { bot, at } of receipts) {
    if (!flow.outside.includes(bot) || !Number.isFinite(at)) continue
    last.set(bot, Math.max(last.get(bot) ?? -Infinity, at))
  }
  if (!last.size) return null
  const since = Math.max(...last.values())
  if (now - since < flow.botPendingTimeoutMs) return null
  const next = flow.outside.find(id => !last.has(id))
  return next ? { bot: next } : { reason: "bots-silent", since }
}
