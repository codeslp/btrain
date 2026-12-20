// Isolated stdio MCP tool. This process has no repository or workflow API.
import { createConnection } from "node:net"
import { once } from "node:events"
import { createInterface } from "node:readline"

const tool = {
  name: "submit_review",
  description: "Return the terminal review to the local observer in memory. No publication, writes or lane changes.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["frame"],
    properties: { frame: { type: "string", description: "Compact JSON review as specified in the prompt." } },
  },
  // The tool only transports an ephemeral observation to its parent. It
  // cannot publish, persist a verdict, or change the workspace or lane.
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}

async function submit(params) {
  const args = params?.arguments
  const frame = params?.name === tool.name && typeof args?.frame === "string" &&
    Object.keys(args).length === 1 && Buffer.byteLength(args.frame) <= 65536 ? args.frame : ""
  const socket = createConnection(process.argv[2])
  socket.setTimeout(5000, () => socket.destroy(new Error("Observation timeout")))
  try {
    const reply = once(socket, "end")
    let ack = ""
    socket.setEncoding("utf8")
    socket.on("data", chunk => { ack += chunk })
    socket.end(frame)
    await reply
    if (ack !== "received") throw new Error("Closed")
    return { content: [{ type: "text", text: "Observation received. Do not submit again." }] }
  } finally {
    socket.destroy()
  }
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let request
  try {
    request = JSON.parse(line)
    if (request.id === undefined) continue
    let result
    switch (request.method) {
      case "initialize":
        result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: "btrain-review", version: "1" } }
        break
      case "ping": result = {}; break
      case "tools/list": result = { tools: [tool] }; break
      case "tools/call": result = await submit(request.params); break
      default: throw new Error("Unsupported method")
    }
    console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }))
  } catch {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: request?.id ?? null,
      error: { code: -32603, message: "Review tool unavailable" } }))
  }
}
