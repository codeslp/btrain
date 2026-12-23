// Kept apart from identity.mjs, so a caller can hash text without file or Git access.
import { createHash } from "node:crypto"

export const digest = value => createHash("sha256").update(value).digest("hex")
