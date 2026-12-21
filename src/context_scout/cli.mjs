#!/usr/bin/env node
import { parseArgs } from "node:util"
import { schemaVersion, ScoutError } from "./contract.mjs"
import { scout } from "./scout.mjs"
import { render } from "./render.mjs"

const help = `context-scout scout --task "question" [--repo DIR] [--scope PATH]... [--limit 1-20] [--json]

Search tracked working files in a local Git checkout. Scopes are root-relative.
Use double quotes inside a question for a literal phrase. Default limit: 5 files.
Results are leads. No tests, network calls, indexes or saved investigations.`

function main(args) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return console.log(help)
  if (args[0] !== "scout") throw new ScoutError(help)
  const { values } = parseArgs({ args: args.slice(1), options: {
    task: { type: "string" }, repo: { type: "string" },
    scope: { type: "string", multiple: true }, limit: { type: "string", default: "5" },
    json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } })
  if (values.help) return console.log(help)
  if (!values.task || !/^([1-9]|1[0-9]|20)$/.test(values.limit)) throw new ScoutError(help)
  const result = scout({ ...values, limit: Number(values.limit) })
  console.log(values.json ? JSON.stringify(result) : render(result))
}

try {
  main(process.argv.slice(2))
} catch (err) {
  const invalid = String(err.code).startsWith("ERR_PARSE_ARGS")
  const message = err instanceof ScoutError ? err.message : invalid ? help : "Local discovery failed."
  console.error(process.argv.includes("--json") ? JSON.stringify({ schemaVersion, error: message }) : message)
  process.exitCode = err instanceof ScoutError ? err.status : invalid ? 2 : 1
}
