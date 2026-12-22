#!/usr/bin/env node
import { parseArgs } from "node:util"
import { schemaVersion, ScoutError } from "./contract.mjs"
import { scout } from "./scout.mjs"
import { compactResult, render } from "./render.mjs"

const help = `context-scout scout --task "question" [--repo DIR] [--scope PATH]... [--limit 1-20]
  [--kind routine|feature|regression|migration|specification|review]
  [--criterion implementation|verification|callers|specification|history]...
  [--read-limit 1-10000 | --progressive --json] [--candidates --json] [--no-syntax] [--history] [--profile generic|javascript|python|specs]...
  [--mode auto|exact|discover] [--explain | --compact] [--timeout-ms 1-15000] [--json]

Search tracked working files in a local Git checkout. Scopes are root-relative.
Auto matches a single identifier exactly and explores questions. Exact is case-sensitive.
Use double quotes inside a question for a literal phrase. Default limit: 5 files.
Results are leads. No tests, network calls, indexes or saved investigations.`

async function main(args) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return console.log(help)
  if (args[0] !== "scout") throw new ScoutError(help)
  const { values } = parseArgs({ args: args.slice(1), options: {
    task: { type: "string" }, repo: { type: "string" },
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
  const controller = new AbortController()
  process.once("SIGINT", () => controller.abort())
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
