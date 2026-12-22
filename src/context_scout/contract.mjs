export const schemaVersion = 1

export class ScoutError extends Error {
  constructor(message, status = 2) {
    super(message)
    this.status = status
  }
}

// Internal source metadata. Discovery returns leads, never a test verdict.
export const trackedText = Object.freeze({
  id: "tracked-text",
  capabilities: ["identifier", "phrase", "terms"],
  availability: "local Git worktree",
  external: false,
  cost: 0,
  freshness: "read current working files on each invocation",
  cancellation: "shared deadline and abort signal for scans and Git children",
  results: "ranked file and line references, matched terms, optional symbol and explicit gaps",
})

export const limits = Object.freeze({
  lineChars: 8192,
  fileBytes: 2 * 1024 * 1024,
  childBytes: 32 * 1024 * 1024,
  totalBytes: 32 * 1024 * 1024,
  timeoutMs: 15000,
})
