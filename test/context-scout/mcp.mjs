// A minimal local client for the real server process.
import { spawn, spawnSync } from "node:child_process"
import { createInterface } from "node:readline"
import { cli } from "./continuity.mjs"

export function connect(t, f, args = [], { client = "tester", env = f.env } = {}) {
  const child = spawn(process.execPath, [cli, "mcp", "--root", f.repo, "--client", client, ...args], { cwd: f.base, env })
  t.after(() => child.kill("SIGKILL"))
  const messages = [], pending = new Map()
  let next = 0, errors = ""
  child.stderr.on("data", chunk => { errors += chunk })
  createInterface({ input: child.stdout }).on("line", line => {
    const message = JSON.parse(line)
    messages.push(message)
    pending.get(message.id)?.(message)
  })
  const closed = new Promise(resolve => child.once("close", code => resolve({ code, errors })))
  const write = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
  function request(method, params, id = ++next) {
    const answer = new Promise((resolve, reject) => {
      pending.set(id, resolve)
      closed.then(({ errors }) => reject(new Error("Server closed: " + errors)))
    })
    write({ id, method, params })
    return answer
  }
  async function start(name = client) {
    return request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version: "1" } })
  }
  async function call(name, args) {
    const { result, error } = await request("tools/call", { name, arguments: args })
    if (error) throw new Error(error.message)
    return result
  }
  async function report(name, args) {
    const result = await call(name, args)
    if (result.isError) throw new Error(result.structuredContent.error)
    return result.structuredContent
  }
  return { child, messages, closed, write, request, start, call, report }
}

export function direct(f, args) {
  const { stdout, stderr } = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd: f.repo, env: f.env, encoding: "utf8" })
  return JSON.parse(stdout || stderr)
}
