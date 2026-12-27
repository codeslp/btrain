// Runs several callers of the lock against real files, one file system call at
// a time, in an order that the test chooses. Each caller is a worker thread
// that stops before every call. Process ids are simulated, so a caller can
// "die" between any two calls and leave its files behind.
import { Worker } from "node:worker_threads"

export const STEP = 1 // stopped before a file system call
export const IDLE = 2 // no lock and no work
export const HOLDS = 3 // tryLock returned the lock
const RUNNING = 0
const GO = 1, DIE = 2, SWEEP = 3
const pids = 100_000

const source = `
  const { workerData, parentPort } = require("node:worker_threads")
  const { syncBuiltinESMExports } = require("node:module")
  const fs = require("node:fs")
  const { index, module, path, state, order, alive, next } = workerData
  let pid, dead = false
  const born = () => { dead = false; pid = Atomics.add(next, 0, 1); Atomics.store(alive, pid, 1) }
  Object.defineProperty(process, "pid", { get: () => pid })
  process.kill = other => {
    if (!Atomics.load(alive, other)) throw Object.assign(new Error("gone"), { code: "ESRCH" })
    return true
  }
  function stop(kind) {
    Atomics.store(order, index, 0)
    Atomics.store(state, index, kind)
    Atomics.notify(state, index)
    Atomics.wait(order, index, 0)
    const given = Atomics.load(order, index)
    if (given === ${DIE}) { dead = true; Atomics.store(alive, pid, 0); throw new Error("died") }
    return given
  }
  import(module).then(({ tryLock, sweepLock }) => {
    for (const name of ["mkdirSync", "writeFileSync", "renameSync", "lstatSync", "readdirSync", "unlinkSync", "rmdirSync"]) {
      const real = fs[name]
      fs[name] = (...args) => {
        // A dead process runs no cleanup.
        if (dead) throw new Error("died")
        stop(${STEP})
        return real(...args)
      }
    }
    syncBuiltinESMExports()
    born()
    parentPort.postMessage("ready")
    while (true) {
      try {
        if (stop(${IDLE}) === ${SWEEP}) { sweepLock(path); continue }
        const lock = tryLock(path)
        if (!lock) continue
        stop(${HOLDS})
        lock.release()
      } catch (error) {
        if (!dead) { Atomics.store(state, index, 9); Atomics.notify(state, index); throw error }
        born()
      }
    }
  })
`

export async function callers(t, count, path, module) {
  const shared = length => new Int32Array(new SharedArrayBuffer(4 * length))
  const state = shared(count), order = shared(count), alive = shared(pids), next = shared(1)
  next[0] = 1
  const errors = []
  const workers = Array.from({ length: count }, (_, index) => new Worker(source,
    { eval: true, workerData: { index, module, path, state, order, alive, next } }))
  t.after(() => Promise.all(workers.map(worker => worker.terminate())))
  await Promise.all(workers.map(worker => new Promise((resolve, reject) => {
    worker.once("message", resolve)
    worker.on("error", error => { errors.push(error); reject(error) })
  })))
  const stopped = index => {
    while (Atomics.load(state, index) === RUNNING) {
      if (Atomics.wait(state, index, RUNNING, 20_000) === "timed-out") throw new Error("A caller did not stop.")
    }
    const kind = Atomics.load(state, index)
    if (kind === 9) throw new Error("A caller failed with an unexpected error.")
    return kind
  }
  function give(index, value) {
    stopped(index)
    Atomics.store(state, index, RUNNING)
    Atomics.store(order, index, value)
    Atomics.notify(order, index)
    stopped(index)
    const holders = workers.filter((_, other) => stopped(other) === HOLDS).length
    if (holders > 1) throw new Error(`${holders} callers hold the lock.`)
    return stopped(index)
  }
  const step = index => give(index, GO)
  return {
    at: stopped,
    step,
    die: index => give(index, DIE),
    sweep: index => give(index, SWEEP),
    // Runs one caller, and nobody else, until its attempt is decided.
    finish(index) {
      let kind = step(index)
      while (kind === STEP) kind = step(index)
      return kind
    },
  }
}
