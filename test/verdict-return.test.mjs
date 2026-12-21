import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { promisify } from "node:util"

import { VERDICT_DONE_FILE_ENV } from "../src/brain_train/review/verdict-return.mjs"

const exec = promisify(execFile)
const MODULE = new URL("../src/brain_train/review/verdict-return.mjs", import.meta.url).href

// The marker must appear only when the process exits, after the command's
// last step, so the child checks for it before exiting.
async function runVerdictProcess(env) {
  const script = [
    `import { existsSync } from "node:fs"`,
    `import { markVerdictReturnedAtExit } from ${JSON.stringify(MODULE)}`,
    `markVerdictReturnedAtExit()`,
    `const file = process.env.${VERDICT_DONE_FILE_ENV}`,
    `console.log(file && existsSync(file) ? "early" : "pending")`,
  ].join("\n")
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", script], {
    env: { PATH: process.env.PATH, ...env },
  })
  return stdout.trim()
}

describe("verdict return marker", () => {
  it("is written when a dispatched verdict process exits, not before", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "bt-verdict-return-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const file = join(dir, "done")
    assert.equal(await runVerdictProcess({ BTRAIN_PEER_REVIEW: "1", [VERDICT_DONE_FILE_ENV]: file }), "pending")
    assert.equal(existsSync(file), true)
  })

  it("is not written outside a dispatched review", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "bt-verdict-return-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const file = join(dir, "done")
    assert.equal(await runVerdictProcess({ [VERDICT_DONE_FILE_ENV]: file }), "pending")
    assert.equal(existsSync(file), false)
  })
})
