import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs"
import { digest } from "./identity.mjs"
import path from "node:path"

export function readText(root, file, limits, remaining, read = readSync, fingerprint = false) {
  let fd
  let bytes = 0
  try {
    const target = path.join(root, file)
    if (path.relative(root, target) !== file || realpathSync(target) !== target) return { gap: "unavailable" }
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile()) return { gap: "unavailable" }
    if (stat.size > limits.fileBytes) return { gap: "oversized" }
    if (stat.size > remaining) return { gap: "byte limit" }
    const buffer = Buffer.alloc(stat.size)
    const prefix = Math.min(stat.size, 8192)
    bytes = read(fd, buffer, 0, prefix)
    const binary = buffer.subarray(0, bytes).includes(0)
    if (!binary && bytes === prefix && bytes < stat.size) {
      bytes += read(fd, buffer, bytes, stat.size - bytes)
    }
    const after = fstatSync(fd)
    if (bytes !== (binary ? prefix : stat.size) || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
      return { gap: "changed during read", bytes }
    }
    if (binary || buffer.includes(0, prefix)) return { bytes }
    return { text: buffer.toString("utf8"), bytes, ...(fingerprint && { fingerprint: digest(buffer) }) }
  } catch {
    return { gap: "unavailable", bytes }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
