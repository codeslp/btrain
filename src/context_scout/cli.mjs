#!/usr/bin/env node
import { parseArgs } from "node:util"
import { schemaVersion, ScoutError } from "./contract.mjs"
import { scout } from "./scout.mjs"
import { continuity } from "./continuity.mjs"
import { compactResult, render, renderImpact, renderInvestigation } from "./render.mjs"
import { impact } from "./impact.mjs"

const help = `context-scout scout --task "question" [--repo DIR] [--scope PATH]... [--limit 1-20]
  [--kind routine|feature|regression|migration|specification|review]
  [--criterion implementation|verification|callers|specification|history]...
  [--read-limit 1-10000 | --progressive --json] [--candidates --json] [--no-syntax] [--history] [--profile generic|javascript|python|specs]...
  [--mode auto|exact|discover] [--explain | --compact] [--timeout-ms 1-15000] [--json]

Search tracked working files in a local Git checkout. Scopes are root-relative.
Auto matches a single identifier exactly and explores questions. Exact is case-sensitive.
Use double quotes inside a question for a literal phrase. Default limit: 5 files.
Results are leads. No tests or network calls. Add --save for private continuity.
context-scout show|gaps|forget ID [--repo DIR] [--json]
context-scout ask ID "specific question" [--criterion TYPE] [--revision N]
context-scout refresh ID [--task "original question" [--question qN]] [--revision N]
Saved views accept --detail briefing|sources|audit.
context-scout impact --base REF | --staged | --file PATH [--repo DIR] [--scope PATH]... [--limit 1-50]
  [--co-change] [--timeout-ms 1-15000] [--json]
Trace a local change to observed callers, requirements, tests and history. Nothing is executed or saved.
context-scout mcp --root DIR --client NAME [--scope PATH]... [--allow-save]
Serve these operations to one local MCP client over standard input and output.`

function wholeNumber(value, max, message) {
  if (value === undefined) return
  if (!/^[1-9]\d*$/.test(value) || Number(value) > max) throw new ScoutError(message)
  return Number(value)
}

async function main(args) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return console.log(help)
  if (args[0] === "mcp") {
    const { serve } = await import("./mcp/server.mjs")
    return serve(args.slice(1))
  }
  const controller = new AbortController()
  process.once("SIGINT", () => controller.abort())
  const signal = controller.signal
  const [operation, id] = args
  async function saved(options) {
    const report = await continuity(operation, { ...options, signal })
    console.log(options.json ? JSON.stringify(report) : renderInvestigation(report, options.detail ?? "briefing"))
  }
  if (operation === "impact") {
    const string = { type: "string" }, boolean = { type: "boolean" }
    const { values } = parseArgs({ args: args.slice(1), options: { base: string, staged: boolean, file: string, repo: string,
      scope: { ...string, multiple: true }, limit: string, "timeout-ms": string, "co-change": boolean, json: boolean, help: { ...boolean, short: "h" } } })
    if (values.help) return console.log(help)
    const report = await impact({ ...values, signal, coChange: values["co-change"],
      limit: wholeNumber(values.limit, 50, "Use a limit between 1 and 50."),
      timeoutMs: wholeNumber(values["timeout-ms"], 15000, "Use a timeout between 1 and 15000 milliseconds.") })
    console.log(values.json ? JSON.stringify(report) : renderImpact(report))
    if (signal.aborted) process.exitCode = 130
    else if (report.outcome === "unavailable") process.exitCode = 1
    return
  }
  if (operation !== "scout") {
    if (!["show", "ask", "gaps", "refresh", "forget"].includes(operation) || !id) throw new ScoutError(help)
    const ask = operation === "ask"
    if (ask && (!args[2] || args[2].startsWith("--"))) throw new ScoutError(help)
    const string = { type: "string" }
    const { values } = parseArgs({ args: args.slice(ask ? 3 : 2), options: {
      repo: string, json: { type: "boolean" }, detail: string,
      ...(ask && { criterion: { ...string, multiple: true } }),
      ...(operation === "refresh" && { task: string, question: string }), ...((ask || operation === "refresh") && { revision: string }),
    } })
    return saved({ id, ...values, ...(ask && { task: args[2] }) })
  }
  const { values } = parseArgs({ args: args.slice(1), options: {
    save: { type: "boolean" }, detail: { type: "string" }, task: { type: "string" }, repo: { type: "string" },
    scope: { type: "string", multiple: true }, limit: { type: "string", default: "5" },
    kind: { type: "string" }, criterion: { type: "string", multiple: true },
    history: { type: "boolean" }, profile: { type: "string", multiple: true },
    mode: { type: "string", default: "auto" }, explain: { type: "boolean" },
    "timeout-ms": { type: "string" }, "read-limit": { type: "string" },
    candidates: { type: "boolean" }, progressive: { type: "boolean" }, "no-syntax": { type: "boolean" }, compact: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } })
  if (values.help) return console.log(help)
  if (!values.task || !/^([1-9]|1[0-9]|20)$/.test(values.limit)) throw new ScoutError(help)
  if (values.compact && values.explain) throw new ScoutError("Choose either compact or explain.")
  const timeoutMs = values["timeout-ms"] === undefined ? undefined : Number(values["timeout-ms"])
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000)) {
    throw new ScoutError("Use a timeout between 1 and 15000 milliseconds.")
  }
  const readLimit = values["read-limit"] === undefined ? undefined : Number(values["read-limit"])
  if (values.candidates && !values.json) throw new ScoutError("Use --candidates with --json.")
  if (values.progressive && !values.json) throw new ScoutError("Use --progressive with --json for newline-delimited results.")
  const onPreview = values.progressive ? event => console.log(JSON.stringify(event)) : undefined
  if (values.save) {
    if (values.compact || values.explain || values.candidates || values.progressive) throw new ScoutError(help)
    return saved({ ...values, readLimit, syntax: !values["no-syntax"], timeoutMs, limit: Number(values.limit) })
  }
  if (values.detail) throw new ScoutError("Use --detail with a saved investigation.")
  const result = await scout({ ...values, readLimit, onPreview, syntax: !values["no-syntax"], timeoutMs, signal: controller.signal, limit: Number(values.limit) })
  if (controller.signal.aborted) process.exitCode = 130
  const output = values.compact ? compactResult(result) : result
  if (values.progressive) output.phase = "final"
  console.log(values.json ? JSON.stringify(output) : render(output))
}

try {
  await main(process.argv.slice(2))
} catch (err) {
  const invalid = String(err.code).startsWith("ERR_PARSE_ARGS")
  const message = err instanceof ScoutError ? err.message : invalid ? help : "Local discovery failed."
  console.error(process.argv.includes("--json") ? JSON.stringify({ schemaVersion, error: message }) : message)
  process.exitCode = err instanceof ScoutError ? err.status : invalid ? 2 : 1
}
