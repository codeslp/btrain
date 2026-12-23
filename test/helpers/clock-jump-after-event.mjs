// Preload for a btrain child process: `node --import <this file> cli.mjs ...`.
//
// A test of a caller deadline must first let the work under test happen. A
// short real deadline races process startup instead: a new executable can take
// seconds to start on a busy Mac, so the deadline passes before the reviewer
// runs. With this preload the test passes a generous --timeout, and time moves
// forward by BTRAIN_TEST_JUMP_MS once the file named by BTRAIN_TEST_JUMP_FILE
// contains BTRAIN_TEST_JUMP_TEXT.
//
// Time moves in STEPS equal steps, STEP_MS of real time apart, so a poll loop
// also sees the times before the deadline and an action that comes too early
// still shows. Date and the global setTimeout move together, in this process
// only. A timer due later than the whole jump keeps waiting, so a jump of
// exactly the caller's --timeout expires that deadline and no later one.
// timers/promises (the poll sleeps) keeps real time. The `timeout` option of a
// promisified execFile runs on Node's internal timers, so it is taken over
// here: the same limit and signal, on the clock that moves.
import childProcess from "node:child_process"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { promisify } from "node:util"

const STEPS = 10
const STEP_MS = 100

const file = process.env.BTRAIN_TEST_JUMP_FILE || ""
const text = process.env.BTRAIN_TEST_JUMP_TEXT || ""
const jumpMs = Number(process.env.BTRAIN_TEST_JUMP_MS)

if (file) {
  if (!text || !(jumpMs > 0)) throw new Error("clock-jump-after-event needs BTRAIN_TEST_JUMP_TEXT and BTRAIN_TEST_JUMP_MS")
  const RealDate = Date
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const pending = new Map()
  let offset = 0

  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [RealDate.now() + offset])) }
    static now() { return RealDate.now() + offset }
  }

  globalThis.setTimeout = (callback, ms, ...args) => {
    const run = () => {
      pending.delete(handle)
      callback(...args)
    }
    const handle = realSetTimeout(run, ms)
    pending.set(handle, { run, timer: handle, due: Date.now() + (Number(ms) || 0) })
    return handle
  }
  // A caller holds the first handle, even after a step replaced its timer.
  globalThis.clearTimeout = (handle) => {
    realClearTimeout(pending.get(handle)?.timer ?? handle)
    pending.delete(handle)
  }

  const execFile = childProcess.execFile
  const execFileAsync = promisify(execFile)
  childProcess.execFile = Object.defineProperty((...args) => execFile(...args), promisify.custom, {
    value: (command, args, options) => {
      if (!(options?.timeout > 0)) return execFileAsync(command, args, options)
      const running = execFileAsync(command, args, { ...options, timeout: 0 })
      // As Node does, kill once at the limit; the rejection then has `killed`.
      const timer = globalThis.setTimeout(() => running.child.kill(options.killSignal), options.timeout)
      running.child.once("close", () => globalThis.clearTimeout(timer))
      return running
    },
  })
  syncBuiltinESMExports()

  const step = () => {
    offset += jumpMs / STEPS
    for (const entry of pending.values()) {
      realClearTimeout(entry.timer)
      entry.timer = realSetTimeout(entry.run, Math.max(0, entry.due - Date.now()))
    }
  }
  const poll = setInterval(() => {
    let content = ""
    try {
      content = fs.readFileSync(file, "utf8")
    } catch {
      return // not written yet
    }
    if (!content.includes(text)) return
    clearInterval(poll)
    let taken = 0
    const steps = setInterval(() => {
      step()
      if (++taken === STEPS) clearInterval(steps)
    }, STEP_MS)
    steps.unref()
  }, 20)
  poll.unref()
}
