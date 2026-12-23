// One local MCP client over standard input and output. A person starts it with
// explicit settings. Nothing registers it, opens a port or keeps a cache.
import { parseArgs } from "node:util"
import { schemaVersion, ScoutError } from "../contract.mjs"
import { bindPolicy } from "./policy.mjs"
import { call, describe } from "./tools.mjs"

const protocolVersion = "2025-06-18"
const maxLine = 1024 * 1024, maxWaiting = 16
const invalidRequest = -32600, unknownMethod = -32601, invalidParams = -32602, parseError = -32700

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value)
const isId = value => typeof value === "string" || Number.isSafeInteger(value)

export function createSession(policy, send) {
  const waiting = new Map()
  let ready = false, queue = Promise.resolve()
  const reply = (id, result) => send({ jsonrpc: "2.0", id, result })
  const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } })

  function initialize(id, params) {
    // The name is declared by the client. It prevents a mix-up, not an attack.
    if (ready || params.clientInfo?.name !== policy.client) return fail(id, invalidParams, "This server was started for another client.")
    ready = true
    reply(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "context-scout", version: String(schemaVersion) } })
  }

  async function run(id, { name, arguments: args }, signal) {
    let report, text, isError = false
    try {
      report = await call(policy, name, args, signal)
      text = JSON.stringify(report)
    } catch (error) {
      isError = true
      report = { schemaVersion, error: error instanceof ScoutError ? error.message : "Local discovery failed." }
      text = JSON.stringify(report)
    } finally { waiting.delete(id) }
    // A cancelled request gets no answer, so nothing partial leaves here.
    if (!signal.aborted) reply(id, { content: [{ type: "text", text }], structuredContent: report, isError })
  }

  function request(id, method, params) {
    if (method === "ping") return reply(id, {})
    if (method === "initialize") return initialize(id, params)
    if (!ready) return fail(id, invalidRequest, "Initialize first.")
    if (method === "tools/list") return reply(id, { tools: describe(policy) })
    if (method !== "tools/call") return fail(id, unknownMethod, "Unknown method.")
    if (waiting.has(id) || waiting.size >= maxWaiting) return fail(id, invalidRequest, "Duplicate request or too many waiting.")
    const controller = new AbortController()
    waiting.set(id, controller)
    // One at a time, like the CLI, so requests cannot multiply the read limits.
    queue = queue.then(() => run(id, params, controller.signal))
  }

  function receive(line) {
    let message
    try { message = JSON.parse(line) } catch { return fail(null, parseError, "Invalid JSON.") }
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") return fail(null, invalidRequest, "Invalid request.")
    const { id, method, params = {} } = message
    if (id === undefined) {
      if (method === "notifications/cancelled" && isRecord(params)) waiting.get(params.requestId)?.abort()
      return
    }
    if (!isId(id)) return fail(null, invalidRequest, "Invalid request.")
    if (!isRecord(params)) return fail(id, invalidParams, "Invalid parameters.")
    request(id, method, params)
  }

  function close() { for (const controller of waiting.values()) controller.abort() }
  return { receive, close, idle: () => queue }
}

export async function serve(args) {
  const { stdin: input, stdout: output } = process
  const string = { type: "string" }
  const { values } = parseArgs({ args, options: { root: string, client: string, scope: { ...string, multiple: true }, "allow-save": { type: "boolean" } } })
  const policy = await bindPolicy({ ...values, allowSave: values["allow-save"] })
  const session = createSession(policy, message => output.write(JSON.stringify(message) + "\n"))
  const stop = () => {
    session.close()
    input.destroy()
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  output.on("error", stop)
  input.setEncoding("utf8")
  let rest = ""
  try {
    for await (const chunk of input) {
      const lines = (rest + chunk).split("\n")
      rest = lines.pop()
      if ([rest, ...lines].some(line => line.length > maxLine)) throw new ScoutError("A message was too long.")
      for (const line of lines) if (line.trim()) session.receive(line)
    }
  } catch (error) {
    if (!input.destroyed || error instanceof ScoutError) throw error
  } finally {
    session.close()
    await session.idle()
  }
}
