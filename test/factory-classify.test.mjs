// Spec 029 part C: why a job ended (T028-T029).
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { classifyRun, providerOf } from "../src/brain_train/factory/classify.mjs"
import { FAILURES } from "../src/brain_train/factory/ledger.mjs"

const now = Date.parse("2026-12-17T03:00:00Z")
const file = (name) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
const capture = (name) => file(`factory-runs/claude-${name}.jsonl`)
const run = (stdout, extra = {}) => classifyRun({ executable: "claude", exitCode: 1, stdout, ...extra }, now)
const lines = (...events) => events.map((event) => JSON.stringify(event)).join("\n") + "\n"
const good = { type: "result", subtype: "success", is_error: false, terminal_reason: "completed", permission_denials: [], result: "Done" }
const limited = (sample) => capture("rate-limited").replaceAll("API Error: Request rejected (429) · limited", file(`runner-signals/${sample}`).trim())

describe("why a job ended", () => {
  it("classifies real captured failures", () => {
    for (const [name, failure] of [
      ["connection-refused", "connection"], ["expired-certificate", "connection"], ["overloaded", "connection"],
      ["signed-out", "auth"], ["not-logged-in", "auth"], ["rate-limited", "quota"],
    ]) {
      const result = run(capture(name))
      assert.equal(result.failure, failure, name)
      assert.equal(result.provider, "claude", name)
      assert.ok(result.evidence, name)
      assert.ok(Object.hasOwn(FAILURES, result.failure))
    }
  })

  it("reads why Codex failed only from its own event", () => {
    const codex = (stdout, extra = {}) => classifyRun({ executable: "codex", exitCode: 1, stdout, ...extra }, now)
    const refused = codex(file("factory-runs/codex-model-refused.jsonl"))
    assert.equal(refused.failure, "model")
    assert.match(refused.evidence, /gpt-6\.2-sol/)
    const failed = (message) => lines({ type: "turn.failed", error: { message } })
    const status = (code) => failed(JSON.stringify({ type: "error", status: code, error: { message: "No" } }))
    assert.deepEqual([401, 503, 400].map((code) => codex(status(code)).failure), ["auth", "connection", "crashed"])
    assert.equal(codex(failed("Something new")).evidence, "Something new")
    const limit = (words) => codex(failed(`You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at ${words}.`))
    assert.deepEqual([limit("Nov 3rd, 2027 4:20 PM").failure, limit("Nov 3rd, 2027 4:20 PM").resetAt], ["quota", new Date(2027, 10, 3, 16, 20).getTime()])
    const today = limit("5:40 PM").resetAt
    assert.ok(today > now && today - now <= 86_400_000)
    assert.equal(limit("some time").resetAt, null)
    // A worker can write the same words.
    const said = { type: "item.completed", item: { type: "agent_message", text: file("factory-runs/codex-model-refused.jsonl") } }
    assert.equal(codex(lines(said)).failure, "crashed")
  })

  it("notices paid usage only in the CLI's own event", () => {
    const paid = { type: "rate_limit_event", rate_limit_info: { isUsingOverage: true } }
    const done = { exitCode: 0, completed: true }
    assert.equal(run(lines(paid, good), done).paid, true)
    const said = { type: "assistant", message: { content: [{ type: "text", text: JSON.stringify(paid) }] } }
    assert.ok(!run(lines(said, good), done).paid)
    // A review has no product to show, and a run can crash or be stopped.
    for (const end of [{ exitCode: 0 }, { exitCode: 1 }, { exitCode: null, stopped: "overtime" }]) assert.equal(run(lines(paid, good), end).paid, true)
  })

  it("reads the reset time of each limit message", () => {
    assert.equal(run(limited("claude-weekly-limit-dated.txt")).resetAt, Date.parse("2026-12-22T01:00:00Z"))
    assert.equal(run(limited("claude-weekly-limit.txt")).resetAt, Date.parse("2026-12-18T01:00:00Z"))
    assert.equal(run(limited("claude-session-limit.txt")).resetAt, Date.parse("2026-12-18T01:00:00Z"))
    assert.equal(run(capture("rate-limited")).resetAt, null)
  })

  it("ignores the same words when the worker wrote them", () => {
    const words = "You've hit your weekly limit · resets 7pm (America/Chicago)\nAPI Error: Unable to connect to API: SSL certificate has expired\nNot logged in · Please run /login"
    const said = { type: "assistant", message: { model: "claude", content: [{ type: "text", text: words }] } }
    const tool = { type: "user", message: { content: [{ type: "tool_result", content: words }] } }
    assert.equal(run(lines(said, tool, { ...good, result: words }), { exitCode: 0, completed: true }).failure, null)
    assert.equal(run(lines(said, tool)).failure, "crashed")
    assert.equal(run(lines({ ...good, result: words }), { exitCode: 0 }).failure, "crashed")
    assert.equal(run(lines({ ...good, is_error: true, terminal_reason: "max_turns", result: words })).failure, "crashed")
    // An earlier failure that the run recovered from is not the reason it ended.
    assert.equal(run(capture("rate-limited") + lines(good), { exitCode: 0, completed: true }).failure, null)
  })

  it("reports denied commands only when the slice was not finished", () => {
    const denied = { ...good, permission_denials: [{ tool_name: "Bash", tool_input: { command: "git push origin x" } }, { tool_name: "Bash", tool_input: { command: "git push origin x" } }] }
    const result = run(lines(denied), { exitCode: 0 })
    assert.equal(result.failure, "denied")
    assert.deepEqual(result.denied, ["Bash: git push origin x"])
    assert.equal(run(lines(denied), { exitCode: 0, completed: true }).failure, null)
    assert.deepEqual(run(lines(denied), { exitCode: 0, completed: true }).denied, ["Bash: git push origin x"])
  })

  it("prefers the reason btrain stopped the job, except while it was reconnecting", () => {
    const working = lines({ type: "assistant", message: { content: [] } })
    for (const stopped of ["stalled", "overtime"]) assert.equal(run(working, { stopped, exitCode: null }).failure, stopped)
    const retrying = capture("connection-refused").split("\n")[0] + "\n"
    assert.equal(run(retrying, { stopped: "stalled", exitCode: null }).failure, "connection")
    assert.equal(run(capture("rate-limited").split("\n")[0], { stopped: "stalled", exitCode: null }).failure, "quota")
  })

  it("reports a runner that is not installed", () => {
    for (const executable of ["claude", "agent"]) {
      assert.equal(classifyRun({ executable, spawnError: "ENOENT" }, now).failure, "missing")
      assert.equal(classifyRun({ executable, exitCode: 127, stderr: "not found" }, now).failure, "missing")
    }
  })

  it("treats an exit without a result, a kill and a cut-off stream as a crash", () => {
    assert.equal(run("").failure, "crashed")
    assert.equal(run(lines({ ...good, permission_denials: [null, 1] }), { exitCode: 0 }).failure, "crashed")
    assert.equal(run("", { exitCode: null }).failure, "crashed")
    assert.equal(run('{"type":"result","is_err').failure, "crashed")
    assert.equal(run(lines({ ...good, is_error: true, terminal_reason: "api_error", api_error_status: 400, result: "API Error: 400 bad request" })).failure, "crashed")
  })

  it("uses the proof rules of spec 023 for other runners", () => {
    const cursor = file("runner-signals/cursor-weekly-usage-limit.txt")
    assert.equal(classifyRun({ executable: "agent", exitCode: 1, stderr: cursor }, now).failure, "quota")
    assert.equal(classifyRun({ executable: "agent", exitCode: 1, stdout: cursor }, now).failure, "crashed")
    const codex = file("runner-signals/codex-turn-failed-usage-limit.txt")
    assert.equal(classifyRun({ executable: "codex", exitCode: 1, stdout: codex }, now).failure, "quota")
    assert.deepEqual(["claude", "/opt/bin/codex", "agent", "cursor-agent", "gemini", "node"].map(providerOf), ["claude", "codex", "cursor", "cursor", "gemini", ""])
  })
})
