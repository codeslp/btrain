import path from "node:path"

export function pythonImport(file, line) {
  const name = line.match(/^\s*(?:from|import)\s+([.\w]+)/)?.[1]
  if (!name) return
  const dots = name.match(/^\.+/)?.[0].length ?? 0
  const module = name.slice(dots).replaceAll(".", "/")
  if (!dots) return module
  return path.posix.join(path.posix.dirname(file), "../".repeat(dots - 1), module)
}
