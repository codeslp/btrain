// Move a child process to a chosen date. Time still advances normally.
import { writeFileSync } from "node:fs"
import { join } from "node:path"

export const day = 86400000
export function clock(base, options = "") {
  const file = join(base, "clock.cjs")
  writeFileSync(file, `
    const Real = Date, start = Real.now(), at = Number(process.env.FIXTURE_NOW)
    const now = () => at + Real.now() - start
    globalThis.Date = class extends Real {
      constructor(...args) { args.length ? super(...args) : super(now()) }
      static now() { return now() }
    }
  `)
  return at => ({ FIXTURE_NOW: String(at), NODE_OPTIONS: `${options} --require="${file}"`.trim() })
}
