import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs"
import path from "node:path"

export function readText(root, file, limits, remaining) {
  let fd
  try {
    const target = path.join(root, file)
    if (path.relative(root, target) !== file || realpathSync(target) !== target) return { gap: "unavailable" }
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile()) return { gap: "unavailable" }
    if (stat.size > limits.fileBytes) return { gap: "oversized" }
    if (stat.size > remaining) return { gap: "byte limit" }
    const buffer = Buffer.alloc(stat.size)
    const bytes = readSync(fd, buffer)
    const after = fstatSync(fd)
    if (bytes !== stat.size || after.size !== bytes || after.mtimeMs !== stat.mtimeMs) {
      return { gap: "changed during read", bytes }
    }
    if (buffer.includes(0)) return { bytes }
    return { text: buffer.toString("utf8"), bytes }
  } catch {
    return { gap: "unavailable" }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
