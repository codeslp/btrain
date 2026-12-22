import path from "node:path"

export function javascriptImport(file, line) {
  const name = line.match(/(?:\bfrom\s*|\brequire\(\s*|^\s*import\s*)["'](\.{1,2}\/[^"']+)["']/)?.[1]
  if (!name) return
  return path.posix.join(path.posix.dirname(file), name).replace(/\.[cm]?[jt]sx?$/, "")
}
