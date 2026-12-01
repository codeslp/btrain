import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { readProjectConfig } from "../src/brain_train/core.mjs"

// A "# comment" after a value on the same line is a TOML comment. The parser
// kept it as part of the value, so `reviewer_default = "x"  # note` gave the
// agent name `"x"  # note` (quotes and comment included), and doctor listed
// that text as an agent with no lab.
describe("project.toml trailing comments", () => {
  let tmpDir
  let config

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-toml-comments-"))
    await fs.mkdir(path.join(tmpDir, ".btrain"), { recursive: true })
    await fs.writeFile(
      path.join(tmpDir, ".btrain", "project.toml"),
      [
        "# whole-line comment",
        "[project]",
        'name = "demo"  # the project name',
        "",
        "[agents]  # header comment",
        'reviewer_default = "floord-app-dev"  # note',
        "per_agent = 3 # bare scalar",
        "enabled = true # boolean true",
        "disabled = false\t# boolean false after a tab",
        'active = ["codex", "claude"]  # array',
        'hash_in_string = "issue #42"',
        'hash_in_string_then_comment = "issue #42"  # real comment',
        'escaped_quote = "say \\"hi\\" # still text"  # comment',
        'escaped_backslash = "C:\\\\"  # comment',
        'hash_in_array = ["a#b", "c"]  # comment',
        "no_space = 7#comment",
        "literal = 'a # b'  # comment",
        "",
      ].join("\n"),
    )
    config = await readProjectConfig(tmpDir)
  })

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it("strips a comment after a string value", () => {
    assert.equal(config.project.name, "demo")
    assert.equal(config.agents.reviewer_default, "floord-app-dev")
  })

  it("strips a comment after a table header", () => {
    assert.equal(typeof config.agents, "object")
    assert.equal(config.agents.reviewer_default, "floord-app-dev")
  })

  it("strips a comment after a bare scalar", () => {
    assert.equal(config.agents.per_agent, "3")
    assert.equal(config.agents.no_space, "7")
  })

  it("strips a comment after a boolean", () => {
    assert.equal(config.agents.enabled, true)
    assert.equal(config.agents.disabled, false)
  })

  it("strips a comment after a single-line array", () => {
    assert.deepStrictEqual(config.agents.active, ["codex", "claude"])
  })

  it("keeps a # inside a quoted string", () => {
    assert.equal(config.agents.hash_in_string, "issue #42")
    assert.equal(config.agents.hash_in_string_then_comment, "issue #42")
    assert.deepStrictEqual(config.agents.hash_in_array, ["a#b", "c"])
    // Literal strings are not unquoted (the parser stays narrow), but a # inside one is still text.
    assert.equal(config.agents.literal, "'a # b'")
  })

  it("does not end a string at an escaped quote", () => {
    assert.equal(config.agents.escaped_quote, 'say "hi" # still text')
    assert.equal(config.agents.escaped_backslash, "C:\\")
  })
})
