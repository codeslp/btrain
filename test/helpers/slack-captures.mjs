// The synthetic controls exercise the assertions without satisfying T003.
import { it } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"

function one(body, ts) {
  assert.equal(body.ok, true)
  assert.ok(Array.isArray(body.messages))
  const matches = body.messages.filter(message => message.ts === ts)
  assert.equal(matches.length, 1, "expected exactly one matching message")
  return matches[0]
}

export function selectMessages(name, { history, replies, targetTs }) {
  assert.ok(typeof targetTs === "string" && /^\d+\.\d+$/.test(targetTs))
  const reply = one(replies, targetTs)
  const threaded = name === "approve" || name === "broadcast"
  const parentTs = threaded ? reply.thread_ts : targetTs
  assert.ok(typeof parentTs === "string" && /^\d+\.\d+$/.test(parentTs))
  if (threaded) assert.notEqual(parentTs, targetTs)
  const parent = one(replies, parentTs)
  one(history, parentTs)
  const channel = name === "approve" ? null : one(history, targetTs)
  for (const target of [channel, reply].filter(Boolean)) {
    assert.equal(target.user, "U0000OPER")
    assert.equal(target.thread_ts ?? target.ts, parentTs)
    if (name !== "app") assert.ok(!target.app_id && !target.bot_id)
  }
  if (channel) assert.equal(channel.text, reply.text)
  return { channel, reply, parent }
}

function synthetic(name) {
  const parent = { user: "U0000OPER", ts: "1700000000.000001", text: "parent" }
  const target = { user: parent.user, ts: "1700000001.000001", ...{
    mention: { text: "<@U0000FAKE> hello" },
    files: { text: "btrain&gt; start owner=codex\ntask: docs\nfiles: <http://README.md|README.md>, src/x.py" },
    app: { text: "btrain&gt; status", app_id: "A0000FAKE" },
    approve: { text: "approve", thread_ts: parent.ts },
    broadcast: { text: "btrain&gt; status", thread_ts: parent.ts, subtype: "thread_broadcast" },
    code: { text: "```\nbtrain&gt; status\n```" },
  }[name] }
  const messages = target.thread_ts ? [parent, target] : [target]
  return { targetTs: target.ts, history: { ok: true, messages: name === "approve" ? [parent] : messages },
    replies: { ok: true, messages } }
}

export function captureCase(name, title, check) {
  it("synthetic control — " + title, () => check(selectMessages(name, synthetic(name))))
  it("live capture — " + title, async t => {
    const file = new URL("../fixtures/slack/" + name + ".json", import.meta.url)
    let body
    try {
      body = await readFile(file, "utf8")
    } catch (error) {
      if (error.code === "ENOENT") return t.skip("needs sanitized T003 " + name + ".json")
      throw error
    }
    check(selectMessages(name, JSON.parse(body)))
  })
}
