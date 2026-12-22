// Move child processes to a chosen date. Time still advances normally, also from
// one process to the next, so their events keep their order on a slow machine.
import { writeFileSync } from "node:fs"
import { join } from "node:path"

export const day = 86400000
export function clock(base, options = "") {
  const file = join(base, "clock.cjs")
  writeFileSync(file, `
    const Real = Date, shift = Number(process.env.FIXTURE_SHIFT)
    const now = () => Real.now() + shift
    globalThis.Date = class extends Real {
      constructor(...args) { args.length ? super(...args) : super(now()) }
      static now() { return now() }
    }
  `)
  return at => ({ FIXTURE_SHIFT: String(at - Date.now()), NODE_OPTIONS: `${options} --require="${file}"`.trim() })
}
