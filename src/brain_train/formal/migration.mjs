import fs from "node:fs/promises"
import path from "node:path"
import { directory, git, hash, read, revision, secure, write } from "./storage.mjs"
import { importPilot, verify } from "./verify.mjs"

async function hookDigest(file) {
  try {
    await secure(file)
    const stat = await fs.stat(file)
    if (!(stat.mode & 0o111)) throw Error("Expected an executable pilot hook")
    const bytes = await fs.readFile(file)
    const [shell, marker, command, exit, ...rest] = bytes.toString().split("\n")
    if (
      shell !== "#!/bin/sh" ||
      marker !== "# btrain-formal advisory v1. Local to this clone. Never veto a commit." ||
      !/^\/[a-zA-Z0-9_./-]+\/btrain-formal --hook [|][|] echo "\[btrain-formal\] Advisory needs attention\. See btrain-formal --help\." >&2$/.test(
        command,
      ) ||
      exit !== "exit 0" ||
      rest.some(Boolean)
    )
      throw Error("Unrecognized pilot hook")
    return hash(bytes)
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

// Journal before touching the legacy trigger. A retry can recover after either
// rename or policy publication. Never replace an intervening operator hook.
export async function migrate(root, options) {
  const dir = directory(root)
  const hook = path.join(path.dirname(dir), "hooks", "post-commit")
  const backup = path.join(dir, "post-commit.v1")
  const journal = path.join(dir, "migration.json")
  const policy = path.join(dir, "policy.json")
  const prior = await read(journal)
  const current = await read(policy)
  const active = await hookDigest(hook)
  const saved = await hookDigest(backup)
  const configured = await git(root, "rev-parse", "--path-format=absolute", "--git-path", "hooks/post-commit")
  if (path.resolve(configured.trim()) !== hook) throw Error("Custom hook location requires manual review")

  async function restore(record) {
    const observed = await read(policy)
    if (
      hash(observed) !== hash(record.before) &&
      hash(observed) !== hash(record.after) &&
      hash(observed) !== hash({ ...record.after, mode: "off" })
    )
      throw Error("Policy changed since migration")
    if (!(await hookDigest(hook))) {
      if ((await hookDigest(backup)) !== record.hookSha) throw Error("Backup changed")
      await fs.link(backup, hook)
    }
    if ((await hookDigest(hook)) !== record.hookSha) throw Error("Pilot hook changed")
    if (record.before) await write(policy, record.before)
    else if (observed) await fs.unlink(policy)
    if ((await hookDigest(backup)) === record.hookSha) await fs.unlink(backup)
    await write(journal, { ...record, status: "restored" })
  }

  if (options.rollback === true) {
    if (!prior || (saved || active) !== prior.hookSha || (active && active !== prior.hookSha))
      throw Error("No matching pilot backup")
    if (options.apply === true) await restore(prior)
    return { status: options.apply === true ? "restored" : "preview", hookSha: prior.hookSha }
  }
  if (saved || !active || current?.mode === "advisory" || current?.contracts?.length)
    throw Error("Expected a single legacy trigger and no existing contracts")
  const head = await revision(root, "HEAD")
  const candidate = await importPilot(root, options["pilot-runtime"])
  const review = {
    id: candidate.id,
    head,
    hookSha: active,
    candidateSha: hash(candidate),
    probeSha: candidate.adapterHash,
  }
  if (options.apply !== true) return { status: "preview", ...review }
  if (
    options.head !== head ||
    options["hook-sha"] !== active ||
    options["candidate-sha"] !== review.candidateSha ||
    options["probe-sha"] !== candidate.adapterHash
  )
    throw Error("Review the current migration preview first")
  // The stock trigger runs the legacy probe. Rehearse that exact probe on
  // both sides of the switch, even if a later adapter survived rollback.
  const result = await verify(root, head, candidate, {
    legacyRehearsal: true,
    "probe-sha": candidate.adapterHash,
    fresh: true,
    signal: options.signal,
  })
  const phases = result.phases
  if (
    result.pin !== "pass" ||
    phases?.model.status !== "pass" ||
    phases.control0.status !== "pass" ||
    phases.implementation.status !== "partial" ||
    phases.implementation.code !== 0
  )
    throw Error("Pilot comparison failed")
  const after = { schemaVersion: 1, mode: "advisory", contracts: [candidate] }
  const record = { ...review, before: current, after, status: "prepared", key: result.key }
  if (
    (await revision(root, "HEAD")) !== head ||
    (await hookDigest(hook)) !== active ||
    hash(await importPilot(root, options["pilot-runtime"])) !== review.candidateSha
  )
    throw Error("Pilot changed during verification")
  await write(journal, record)
  // Move the file as one operation. If an editor won the race, restore that
  // exact file with an exclusive link, never replacing a subsequent edit.
  await fs.rename(hook, backup)
  try {
    if ((await hookDigest(backup)) !== active || hash(await read(policy)) !== hash(current))
      throw Error("Pilot hook or policy changed")
    await write(policy, after)
    const check = await verify(root, head, candidate, { legacyRehearsal: true })
    if (
      check.key !== record.key ||
      check.status !== "partial" ||
      !check.phases.implementation.reused ||
      (await hookDigest(hook)) ||
      (await revision(root, "HEAD")) !== head
    )
      throw Error("Native replay failed")
    await write(journal, { ...record, status: "active" })
    return { ...review, status: "active", coverage: "partial" }
  } catch (error) {
    if ((await hookDigest(backup).catch(() => null)) !== active) {
      await fs.link(backup, hook)
      await fs.unlink(backup)
    } else await restore(record)
    throw error
  }
}
