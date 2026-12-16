import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import test from "node:test"
import { codexPeerReviewArgs } from "../src/brain_train/local_review.mjs"
import { freshReviewArgs, freshReviewParentEnv } from "../src/brain_train/review/fresh-session.mjs"

test("fresh Codex keeps the read-only peer controls and configuration", () => {
  const configured = ["exec", "-c", "model_reasoning_effort=high"]
  const peer = codexPeerReviewArgs(configured, { model: "example", repoRoot: "/repo", prompt: "Review the diff" })
  const actual = freshReviewArgs("/opt/bin/codex", configured, peer)
  assert.deepEqual(actual, ["exec", "--ephemeral", ...peer.slice(1)])
  assert.ok(actual.includes("read-only"))
  assert.ok(actual.includes("-c"))
  assert.deepEqual(freshReviewArgs("codex", [], actual), actual)
})

test("Claude uses nonpersistent print mode and Gemini gets a unique ID every time", () => {
  const args = Object.freeze(["-p", "--permission-mode", "dontAsk", "review"])
  const claude = freshReviewArgs("claude", [], args)
  assert.deepEqual(claude, ["-p", "--no-session-persistence", ...args.slice(1)])
  assert.deepEqual(freshReviewArgs("claude", [], claude), claude)
  const gemini = () => freshReviewArgs("gemini", [], ["-p", "review"])
  const first = gemini()
  assert.equal(first[0], "--session-id")
  assert.match(first[1], /^[a-f0-9-]{36}$/)
  assert.notEqual(first[1], gemini()[1])
  assert.deepEqual(first.slice(2), ["-p", "review"])
})

test("reject forbidden switches both before and after normalization without printing arguments", () => {
  for (const [runner, flags, peer] of [
    ["claude", ["-c", "--continue", "-r", "-rPRIVATE", "-pc", "--resume=PRIVATE", "--fork-session", "--from-pr", "--session-id"], ["-p"]],
    ["codex", ["resume", "fork", "--session-id=PRIVATE", "--session-other"], ["exec"]],
    ["gemini", ["--session-id=PRIVATE", "--sessionId=PRIVATE", "-pr", "--resume", "-r", "-rPRIVATE"], []],
  ]) {
    for (const flag of flags) {
      for (const [before, after] of [[[flag], peer], [[], [...peer, flag]]]) {
        assert.throws(() => freshReviewArgs(runner, before, after), { message: "Unsafe fresh review arguments" })
      }
    }
  }
  for (const runner of ["agent", "cursor-agent", "npx", "unknown"]) {
    assert.throws(() => freshReviewArgs(runner, [], []))
  }
  assert.throws(() => freshReviewArgs("codex", [], ["--help", "exec"]))
  assert.throws(() => freshReviewArgs("claude", [], ["--", "-p"]))
  assert.throws(() => freshReviewArgs("codex", [], ["exec", "--ephemeral=false"]))
  assert.throws(() => freshReviewArgs("claude", [], ["-p", "--no-session-persistence=false"]))
  assert.throws(() => freshReviewArgs("gemini", [], [null]))
})

test("filter the parent before injecting trusted lane scope and live review identity", () => {
  const allowed = ["PATH", "HOME", "TMPDIR", "TERM", "LANG", "SHELL", "USER", "HTTP_PROXY",
    "https_proxy", "no_proxy", "ALL_PROXY", "OPENAI_API_KEY", "ORG_API_TOKEN", "BTRAIN_CUSTOM_API_TOKEN",
    "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CODEX_HOME",
    "GOOGLE_CLOUD_PROJECT", "GOOGLE_APPLICATION_CREDENTIALS", "EXPLICIT_SESSION"]
  const parent = Object.freeze({
    ...Object.fromEntries(allowed.map(k => [k, "allowed"])), NODE_OPTIONS: "private",
    CODEX_THREAD_ID: "private", WRITER_SESSION: "private", BTRAIN_LANE: "wrong",
    BTRAIN_AGENT: "wrong", BTRAIN_PEER_REVIEW_ROUND: "wrong", OTHER_API_KEY: "private",
    USER_SECRET: "private", DISABLED: "private",
  })
  const env = freshReviewParentEnv(parent, { env_allow: ["EXPLICIT_SESSION", "DISABLED", "BTRAIN_LANE"],
    env_deny: ["DISABLED", "OTHER_API_KEY"] })
  assert.deepEqual(Object.keys(env).sort(), allowed.sort())
  assert.throws(() => freshReviewParentEnv(parent, { env_allow: "SESSION" }))
  assert.throws(() => freshReviewParentEnv(parent, { env_deny: [false] }))
  const output = execFileSync(process.execPath, ["-e", "console.log(JSON.stringify(process.env))"], {
    env: { ...env, BTRAIN_AGENT: "reviewer", BTRAIN_LANE: "x", BTRAIN_LANE_LOCKED: "1" }, encoding: "utf8",
  })
  assert.doesNotMatch(output, /private|wrong/)
  assert.equal(JSON.parse(output).BTRAIN_AGENT, "reviewer")
})
