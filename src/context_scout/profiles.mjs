import path from "node:path"
import { ScoutError } from "./contract.mjs"

export function profiles(files, overrides) {
  const names = new Set(overrides)
  for (const name of names) {
    if (!["generic", "javascript", "python", "specs"].includes(name)) throw new ScoutError("Unknown profile.")
  }
  const roots = new Set()
  for (const file of files) {
    const manifest = path.posix.basename(file)
    if (["package.json", "pyproject.toml", "setup.py"].includes(manifest)) roots.add(path.posix.dirname(file))
    if (overrides.length) continue
    if (/\.[cm]?[jt]sx?$/.test(file) || manifest === "package.json") names.add("javascript")
    if (/\.pyi?$/.test(file) || manifest === "pyproject.toml") names.add("python")
    if (/(^|\/)specs\/\d+/.test(file)) names.add("specs")
  }
  const active = ["generic", ...[...names].filter(x => x !== "generic").sort()]
  function describe(hit) {
    let dir = path.posix.dirname(hit.path)
    while (dir !== "." && !roots.has(dir)) dir = path.posix.dirname(dir)
    const js = names.has("javascript") && /\.[cm]?[jt]sx?$/.test(hit.path)
    const py = names.has("python") && /\.pyi?$/.test(hit.path)
    if ((js || py) && dir !== ".") hit.package = dir
    if (names.has("specs")) {
      const spec = hit.path.match(/(?:^|\/)specs\/(\d+)[-/]/)
      if (spec) hit.spec = spec[1]
    }
  }
  return { active, describe }
}
