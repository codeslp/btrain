import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"
import { pathToFileURL } from "node:url"
import { lessonStore } from "../src/brain_train/harness/lessons.mjs"

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lesson-")))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const git = async (...args) => (await promisify(execFile)("git", args, { cwd: root })).stdout.trim()
  await git("init", "-qb", "primary")
  await fs.writeFile(path.join(root, "state.js"), "initial")
  await git("add", "state.js")
  await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "base")
  const revision = await git("rev-parse", "HEAD")
  const source = { file: "state.js", revision, fingerprint: createHash("sha256").update("initial").digest("hex") }
  const input = { source, trigger: "state", task: "repair", check: "Check both roots", observation: "secret-example", recheck: "file changes", expires: Date.now() + 100_000 }
  const policy = { mode: "recall", capture: true, recall: true, destinations: ["local"], version: "v1" }
  const opts = { root, policy: () => policy, actor: "alpha", claim: "c1", canCapture: () => true, canRecall: () => true, canVerify: name => name === "beta" }
  const query = { trigger: "state", file: "state.js", task: "repair", destination: "local", budget: 150 }
  return { root, git, input, policy, opts, query, author: lessonStore(opts), reviewer: lessonStore({ ...opts, actor: "beta" }) }
}

test("independent verification, exact recall, worktree sharing and recheck before expansion", async t => {
  const { root, git, input, policy, opts, query, author, reviewer } = await fixture(t)
  const [one, two] = await Promise.all([author.propose(input), author.propose(input)])
  assert.equal(one.id, two.id)
  assert.equal(await author.lookup(query), null)
  await assert.rejects(author.change(one, "verify"))
  await reviewer.change(one, "verify")
  await assert.rejects(reviewer.change(one, "verify"))
  const linked = path.join(root, "linked")
  await git("worktree", "add", "-qb", "topic", linked)
  const other = lessonStore({ ...opts, root: linked })
  const pointer = await other.lookup(query)
  assert.match(pointer.text, /Check both roots/)
  assert.doesNotMatch(pointer.text, /secret-example/)
  assert.equal(await other.expand(pointer, query), "secret-example")
  assert.equal(await other.expand(pointer, query), null)
  for (const override of [{ budget: 1 }, { budget: undefined }, { destination: "hosted" }, { task: "other" }]) {
    assert.equal(await author.lookup({ ...query, ...override }), null)
  }
  const queued = await author.lookup(query)
  policy.destinations = []
  assert.equal(await author.expand(queued, query), null)
  policy.destinations = ["local"]
  await fs.writeFile(path.join(linked, "state.js"), "changed")
  assert.equal(await other.lookup(query), null)
})
test("withdrawal purges text, disabled recall and separate clones abstain", async t => {
  const { input, query, author, reviewer, root, policy } = await fixture(t)
  const one = await author.propose(input)
  const verified = await reviewer.change(one, "verify")
  assert.ok(await author.lookup(query))
  assert.equal(await (await fixture(t)).author.lookup(query), null)
  policy.mode = "off"
  assert.equal(await author.lookup(query), null)
  policy.mode = "recall"
  await author.change(verified, "withdraw")
  assert.equal(await author.lookup(query), null)
  const file = path.join(root, ".git", "btrain-lessons", "records.json")
  assert.doesNotMatch(await fs.readFile(file, "utf8"), /secret-example/)
  await fs.writeFile(file, "{")
  assert.equal(await author.lookup(query), null)
  await assert.rejects(author.propose(input))
})
test("a conflict abstains, replacement invalidates tickets and purging removes bodies", async t => {
  const { git, author, reviewer, root, input, query, opts } = await fixture(t)
  const first = await reviewer.change(await author.propose(input), "verify")
  const old = await author.lookup(query)
  await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "new evidence")
  const revision = await git("rev-parse", "HEAD")
  const next = await reviewer.change(await author.propose({ ...input, source: { ...input.source, revision }, check: "New guidance" }), "verify")
  assert.equal(await author.lookup(query), null)
  await reviewer.change(first, "replace", next)
  assert.match((await author.lookup(query)).text, /New guidance/)
  assert.equal(await author.expand(old, query), null)
  await assert.rejects(author.purge())
  await lessonStore({ ...opts, canPurge: actor => actor === "alpha" }).purge()
  assert.equal(await author.lookup(query), null)
  assert.doesNotMatch(await fs.readFile(path.join(root, ".git", "btrain-lessons", "records.json"), "utf8"), /secret-example|New guidance/)
})
test("missing revision, contrary evidence and disabled settings cannot expose content", async t => {
  const { input, query, opts, author, reviewer, policy } = await fixture(t)
  await assert.rejects(author.propose({ ...input, source: { ...input.source, revision: "a".repeat(40) } }))
  const first = await reviewer.change(await author.propose(input), "verify")
  await reviewer.change(first, "suspend")
  assert.equal(await author.lookup(query), null)
  assert.equal(await lessonStore({ ...opts, root: null }).lookup(query), null)
  policy.mode = "off"
  await assert.rejects(author.propose(input))
})

test("a checkout reached through a symlink canonicalizes only the repository root", async t => {
  const { opts, input, reviewer, query, root } = await fixture(t)
  const alias = root + "-alias"
  await fs.symlink(root, alias, "dir")
  t.after(() => fs.unlink(alias))
  const author = lessonStore({ ...opts, root: alias })
  await reviewer.change(await author.propose(input), "verify")
  assert.ok(await author.lookup(query))
})
test("disable prevents new proposals but still allows explicit withdrawal and owner purge", async t => {
  const { opts, input, policy, author, root } = await fixture(t)
  const ticket = await author.propose(input)
  await author.propose({ ...input, trigger: "other" })
  policy.mode = "off"
  policy.capture = false
  await author.change(ticket, "withdraw")
  await assert.rejects(author.propose(input))
  await lessonStore({ ...opts, canPurge: () => true }).purge()
  const file = path.join(root, ".git", "btrain-lessons", "records.json")
  assert.doesNotMatch(await fs.readFile(file, "utf8"), /secret-example/)
})
test("capture authority and usable pointer size are checked before publication", async t => {
  const { opts, input, author } = await fixture(t)
  await assert.rejects(lessonStore({ ...opts, canCapture: () => false }).propose(input))
  await assert.rejects(author.propose({ ...input, check: "x".repeat(160) }))
})
test("a reviewer losing authority before publication cannot change a draft", async t => {
  const { opts, input, author, reviewer } = await fixture(t)
  const ref = await author.propose(input)
  for (const action of ["verify", "reject", "withdraw", "suspend"]) {
    let calls = 0
    const revoked = lessonStore({ ...opts, actor: "beta", canVerify: () => ++calls === 1 })
    await assert.rejects(revoked.change(ref, action))
  }
  await reviewer.change(ref, "verify")
})
test("authorized purge replaces corrupt or unknown data but refuses hard links", async t => {
  const { root, opts, input, author } = await fixture(t)
  await author.propose(input)
  const owner = lessonStore({ ...opts, canPurge: () => true })
  const file = path.join(root, ".git", "btrain-lessons", "records.json")
  for (const bytes of ["{", '{"schema":99}', "x".repeat(4194305)]) {
    await fs.writeFile(file, bytes)
    await assert.rejects(author.propose(input))
    await owner.purge()
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).notes[0].status, "purged")
  }
  await fs.link(file, file + ".alias")
  await assert.rejects(owner.purge())
})
test("policy changes preserve one event and require independent revalidation", async t => {
  const { input, opts, query, author, policy, reviewer } = await fixture(t)
  const draft = await author.propose(input)
  await assert.rejects(lessonStore({ ...opts, actor: "other" }).propose(input))
  const ref = await reviewer.change(draft, "verify")
  policy.version = "v2"
  assert.equal(await author.lookup(query), null)
  assert.deepEqual(await author.propose(input), ref)
  const suspended = await reviewer.change(ref, "suspend")
  await reviewer.change(suspended, "verify")
  assert.ok(await author.lookup(query))
})
test("suspend and reject remain available without capture, rejected accounts stay rejected", async t => {
  const { input, author, policy, reviewer, query } = await fixture(t)
  const ref = await reviewer.change(await author.propose(input), "verify")
  policy.capture = false
  const suspended = await reviewer.change(ref, "suspend")
  assert.equal(await author.lookup(query), null)
  await reviewer.change(suspended, "reject")
  policy.capture = true
  await assert.rejects(author.propose(input))
})

test("byte-identical sources on a divergent branch are ineligible", async t => {
  const { root, git, input, query, author, reviewer } = await fixture(t)
  const fork = input.source.revision
  const commit = message => git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", message)
  await commit("observed only on primary")
  input.source.revision = await git("rev-parse", "HEAD")
  await reviewer.change(await author.propose(input), "verify")
  assert.ok(await author.lookup(query))
  await git("checkout", "-qb", "sibling", fork)
  await commit("unrelated")
  assert.equal(await fs.readFile(path.join(root, "state.js"), "utf8"), "initial")
  assert.equal(await author.lookup(query), null)
  await git("checkout", "-q", "primary")
  assert.ok(await author.lookup(query))
})

for (const action of ["withdraw", "purge"]) {
  test("lookup abstains when " + action + " occurs between store reads", async t => {
    const { root, opts, input, query, author, reviewer } = await fixture(t)
    const ref = await reviewer.change(await author.propose(input), "verify")
    assert.ok(await author.lookup(query))
    const file = path.join(root, ".git", "btrain-lessons", "records.json")
    const read = fs.readFile
    let changed = false
    t.mock.method(fs, "readFile", async (target, ...args) => {
      const bytes = await read(target, ...args)
      if (target === file && !changed) {
        changed = true
        if (action === "withdraw") await author.change(ref, "withdraw")
        else await lessonStore({ ...opts, canPurge: () => true }).purge()
      }
      return bytes
    })
    assert.equal(await author.lookup(query), null)
    assert.equal(changed, true)
    const state = JSON.parse(await read(file, "utf8"))
    assert.equal(state.notes[0].status, action === "withdraw" ? "withdrawn" : "purged")
    assert.equal(state.notes[0].by, opts.actor)
  })
}

test("withdrawal and purge remove only orphaned staging files under the store lock", async t => {
  const { root, input, author, opts } = await fixture(t)
  const ref = await author.propose(input)
  const file = path.join(root, ".git", "btrain-lessons", "records.json")
  const orphan = file + ".e5dc9845-f8a1-4e94-9ca9-65cc279ba608"
  await fs.copyFile(file, orphan)
  await fs.writeFile(file + ".other", "unrelated")
  await author.change(ref, "withdraw")
  await assert.rejects(fs.access(orphan), { code: "ENOENT" })
  await fs.writeFile(orphan, "private")
  await lessonStore({ ...opts, canPurge: () => true }).purge()
  await assert.rejects(fs.access(orphan), { code: "ENOENT" })
  assert.equal(await fs.readFile(file + ".other", "utf8"), "unrelated")
})

test("targeted withdrawal from recall checks originating claim authority", async t => {
  const { opts, author, reviewer, query, input } = await fixture(t)
  const draft = await author.propose(input)
  const getStore = permitted => lessonStore({ ...opts, actor: "beta", claim: "c2",
    canVerify: (_, origin) => origin === permitted })
  const allowed = getStore("c1")
  await assert.rejects(allowed.change(draft, "withdraw"))
  await reviewer.change(draft, "verify")
  const outsider = getStore("c2")
  await assert.rejects(outsider.withdraw(await outsider.lookup(query)))
  const pointer = await allowed.lookup(query)
  assert.ok(pointer)
  await assert.rejects(allowed.withdraw({ ...pointer }))
  await allowed.withdraw(pointer)
  assert.equal(await author.lookup(query), null)
  assert.equal(await allowed.expand(pointer, query), null)
})

test("independent claims verifying identical evidence produce one active lesson", async t => {
  const { opts, author, reviewer, input, query, root } = await fixture(t)
  const other = lessonStore({ ...opts, claim: "second" })
  const peer = lessonStore({ ...opts, actor: "beta", claim: "second" })
  await reviewer.change(await author.propose(input), "verify")
  await peer.change(await other.propose(input), "verify")
  assert.ok(await other.lookup(query))
  const state = JSON.parse(await fs.readFile(path.join(root, ".git", "btrain-lessons", "records.json"), "utf8"))
  assert.equal(state.notes.filter(n => n.status === "verified").length, 1)
})

test("incompatible evidence cannot hide an eligible replacement", async t => {
  const { author, reviewer, input, query, git, root } = await fixture(t)
  await reviewer.change(await author.propose(input), "verify")
  await fs.writeFile(path.join(root, "state.js"), "new")
  await git("add", "state.js")
  await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "update")
  const source = { file: "state.js", revision: await git("rev-parse", "HEAD"),
    fingerprint: createHash("sha256").update("new").digest("hex") }
  await reviewer.change(await author.propose({ ...input, source, check: "Fresh" }), "verify")
  assert.match((await author.lookup(query))?.text, /Fresh/)
})

test("contrary same-claim reports are separate and ambiguous", async t => {
  const { input, author, reviewer, query } = await fixture(t)
  const first = await author.propose(input)
  const second = await author.propose({ ...input, observation: "contradiction" })
  assert.notEqual(first.id, second.id)
  await reviewer.change(first, "verify")
  await reviewer.change(second, "verify")
  assert.equal(await author.lookup(query), null)
})

test("a transient read failure cannot turn conflicting evidence into a unique match", async t => {
  const { input, author, reviewer, query, root, git } = await fixture(t)
  await reviewer.change(await author.propose(input), "verify")
  await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "new evidence")
  const source = { ...input.source, revision: await git("rev-parse", "HEAD") }
  await reviewer.change(await author.propose({ ...input, source, observation: "contrary" }), "verify")
  const read = fs.readFile
  let failed = false
  t.mock.method(fs, "readFile", async (target, ...args) => {
    if (!failed && target === path.join(root, "state.js")) {
      failed = true
      throw Object.assign(new Error("test read failure"), { code: "EACCES" })
    }
    return read(target, ...args)
  })
  assert.equal(await author.lookup(query), null)
  assert.equal(failed, true)
})

test("reject formatting controls in lesson text", async t => {
  const { input, author } = await fixture(t)
  await assert.rejects(author.propose({ ...input, check: "check\u202eunsafe" }))
})

test("expired evidence renews once as a fresh draft and requires independent review", async t => {
  const { author, reviewer, input, query } = await fixture(t)
  const original = await reviewer.change(await author.propose(input), "verify")
  const pointer = await author.lookup(query)
  assert.ok(pointer)
  const now = Date.now
  t.mock.method(Date, "now", () => now() + 200_000)
  assert.equal(await author.lookup(query), null)
  const renewal = { ...input, expires: Date.now() + 100_000 }
  const renewed = await author.propose(renewal)
  assert.equal(renewed.id, original.id)
  assert.equal(renewed.version, original.version + 1)
  assert.deepEqual(await author.propose(renewal), renewed)
  await assert.rejects(author.change(renewed, "verify"))
  await assert.rejects(reviewer.change(original, "verify"))
  assert.equal(await author.lookup(query), null)
  await reviewer.change(renewed, "verify")
  assert.ok(await author.lookup(query))
  assert.equal(await author.expand(pointer, query), null)
})

test("expansion abstains if HEAD switches to unrelated history with identical bytes", async t => {
  const { author, reviewer, input, query, git, root } = await fixture(t)
  await reviewer.change(await author.propose(input), "verify")
  const pointer = await author.lookup(query)
  assert.ok(pointer)
  const other = await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org",
    "commit-tree", "HEAD^{tree}", "-m", "unrelated")
  const read = fs.readFile
  t.mock.method(fs, "readFile", async (target, ...args) => {
    if (target === path.join(root, "state.js")) await git("checkout", "-q", "--detach", other)
    return read(target, ...args)
  })
  const result = await author.expand(pointer, query)
  assert.equal(await git("rev-parse", "HEAD"), other)
  assert.equal(result, null)
})

test("replacement accepts the canonical version only after this claim verifies it", async t => {
  const { opts, author, reviewer, input, query } = await fixture(t)
  const other = lessonStore({ ...opts, claim: "second" })
  const peer = lessonStore({ ...opts, actor: "beta", claim: "second" })
  const canonical = await reviewer.change(await author.propose(input), "verify")
  const contrary = await peer.change(await other.propose({ ...input, check: "Contrary" }), "verify")
  assert.equal(await other.lookup(query), null)
  await assert.rejects(peer.change(contrary, "replace", canonical))
  const approved = await peer.change(await other.propose(input), "verify")
  assert.deepEqual(approved, canonical)
  await assert.rejects(reviewer.change(contrary, "replace", approved))
  await peer.change(contrary, "replace", approved)
  assert.match((await other.lookup(query)).text, /Check both roots/)
})

test("expansion rechecks local edits during the final store read", async t => {
  const { author, reviewer, input, query, root } = await fixture(t)
  await reviewer.change(await author.propose(input), "verify")
  const pointer = await author.lookup(query)
  assert.ok(pointer)
  let reads = 0
  const read = fs.readFile
  t.mock.method(fs, "readFile", async (target, ...args) => {
    if (path.basename(target) === "records.json" && ++reads === 2) {
      await fs.writeFile(path.join(root, "state.js"), "edited")
    }
    return read(target, ...args)
  })
  assert.equal(await author.expand(pointer, query), null)
  assert.equal(reads, 2)
})

test("repository recall permission alone cannot expose a note to an unauthorized receiving claim", async t => {
  const { opts, input, author, reviewer, query } = await fixture(t)
  await reviewer.change(await author.propose(input), "verify")
  for (const canRecall of [undefined, () => false, () => { throw Error("private reason") }, async () => { throw Error("unavailable") }]) {
    const recipient = lessonStore({ ...opts, claim: "different", canRecall })
    assert.equal(await recipient.lookup(query), null)
  }
})

test("off, unattached, record-only and unapproved destinations perform no recall I/O", async t => {
  const { root, opts, input, query, author, reviewer, policy } = await fixture(t)
  policy.mode = "record"
  await reviewer.change(await author.propose(input), "verify")
  const snapshot = JSON.stringify(policy)
  const read = fs.readFile
  let reads = 0
  t.mock.method(fs, "readFile", (...args) => { reads++; return read(...args) })
  for (const denied of [opts, { ...opts, root: "" }, { ...opts, policy: undefined }, {}]) {
    assert.equal(await lessonStore(denied).lookup(query), null)
  }
  assert.equal(JSON.stringify(policy), snapshot)
  policy.mode = "off"
  let captureChecks = 0
  const off = lessonStore({ ...opts, canCapture: () => { captureChecks++; return true } })
  await assert.rejects(off.propose(input))
  assert.equal(captureChecks, 0)
  assert.equal(await off.lookup(query), null)
  policy.mode = "recall"
  assert.equal(await lessonStore({ ...opts, root: null }).lookup(query), null)
  for (const destination of ["hosted", "preview", "trace", "dashboard", "cache", "review-packet"]) {
    const sent = []
    await author.dispatch({ ...query, destination }, item => sent.push(item))
    assert.deepEqual(sent, [null])
  }
  assert.equal(reads, 0)
  assert.ok(await lessonStore({ ...opts, root }).lookup(query))
})

test("delivery rechecks the authorized claim and source and never retries a failed send", async t => {
  const { opts, author, reviewer, input, query, policy } = await fixture(t)
  const verified = await reviewer.change(await author.propose(input), "verify")
  policy.destinations.push("hosted")
  const request = { ...query, destination: "hosted" }
  let permitted = true
  const store = lessonStore({ ...opts, canRecall: ({ root, actor, claim, version, query }) =>
    permitted && root === opts.root && claim === opts.claim && actor === opts.actor && version === policy.version &&
    query.destination === "hosted" && query.file === "state.js" })
  const pointer = await store.dispatch(request, item => item)
  assert.match(pointer.text, /Check both roots/)
  permitted = false
  assert.equal(await store.expand(pointer, request), null)
  permitted = true
  assert.equal(await store.expand(pointer, request), null)
  const denied = await store.lookup(request)
  await author.change(verified, "withdraw")
  assert.equal(await store.dispatch(request, item => item, denied), null)
  let calls = 0
  await assert.rejects(store.dispatch(request, () => { calls++; throw Error("sender failed") }), /sender failed/)
  assert.equal(calls, 1)
})

test("a same-name clone and fork cannot receive original markers even with identical history", async t => {
  const { root, opts, author, reviewer, input, query, git } = await fixture(t)
  await reviewer.change(await author.propose(input), "verify")
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "independent-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const copy = path.join(dir, path.basename(root))
  await git("clone", "-q", "--local", root, copy)
  const recipient = lessonStore({ ...opts, root: copy })
  const pointer = await author.lookup(query)
  assert.ok(pointer)
  for (const remote of [root, "https://example.invalid/fork"]) {
    await git("-C", copy, "remote", "set-url", "origin", remote)
    assert.equal(await recipient.dispatch(query, value => value), null)
    assert.equal(await recipient.expand(pointer, query), null)
    await assert.rejects(fs.stat(path.join(copy, ".git", "btrain-lessons")), { code: "ENOENT" })
  }
  const file = path.join(root, ".git", "btrain-lessons", "records.json")
  await fs.writeFile(file, "corrupt secret-example")
  assert.equal(await author.lookup(query), null)
  assert.equal(await author.expand(pointer, query), null)
})

test("disabling capture during the final permission check prevents publication", async t => {
  const { root, opts, policy, input } = await fixture(t)
  let checks = 0
  const store = lessonStore({ ...opts, canCapture: async () => {
    if (++checks === 2) policy.mode = "off"
    return true
  } })
  await assert.rejects(store.propose(input))
  await assert.rejects(fs.stat(path.join(root, ".git", "btrain-lessons", "records.json")), { code: "ENOENT" })
})

test("CLI upgrades keep owner data private from dashboard input, diagnostics, caches and traces", async t => {
  const { root, author, reviewer, input, query } = await fixture(t)
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "lesson-home-"))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const env = { HOME: home, PATH: process.env.PATH, BRAIN_TRAIN_HOME: path.join(home, ".btrain"),
    BTRAIN_DASHBOARD_DISABLED: "1", BTRAIN_AGENT: "alpha" }
  const cli = async (...args) => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath,
      [path.resolve("src/brain_train/cli.mjs"), ...args], { cwd: root, env })
    return stdout + stderr
  }
  const init = () => cli("init", root, "--tracked", "--core-only", "--no-hooks", "--agent", "alpha", "--agent", "beta")
  await init()
  await reviewer.change(await author.propose(input), "verify")
  const before = await author.lookup(query)
  assert.ok(before)
  const outputs = [await init(), await cli("handoff"), await cli("status", "--json")]
  assert.deepEqual(await author.lookup(query), before)
  const { createTraceBundle } = await import("../src/brain_train/harness/trace-bundle.mjs")
  await author.dispatch({ ...query, destination: "trace" }, data =>
    createTraceBundle({ repoRoot: root, context: { optional: data } }))
  await author.dispatch(query, async data => {
    assert.deepEqual(data, before)
    // An approved host records exposure only. The pointer stays in memory.
    const trace = await createTraceBundle({ repoRoot: root, context: { lessonUsed: Boolean(data) } })
    assert.match(await fs.readFile(trace.summaryPath, "utf8"), /"lessonUsed":\s*true/)
  })
  async function scan(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) await scan(file)
      if (entry.isFile()) assert.doesNotMatch(await fs.readFile(file, "utf8"), /Check both roots|secret-example/)
    }
  }
  await scan(path.join(root, ".btrain"))
  await scan(home)
  assert.doesNotMatch(outputs.join(""), /Check both roots|secret-example/)
})

test("final claim authorization cannot override revocation of owner policy", async t => {
  const { author, input, opts, policy, query, reviewer } = await fixture(t)
  await reviewer.change(await author.propose(input), "verify")
  for (const patch of [{ mode: "off" }, { destinations: [] }, { version: "v2" }, { recall: false }]) {
    let current = policy
    let calls = 0
    const receiver = lessonStore({ ...opts, policy: () => current, canRecall: () => {
      if (++calls === 2) current = { ...policy, ...patch }
      return true
    } })
    assert.equal(await receiver.lookup(query), null)
    assert.equal(calls, 2)
  }
})

test("a missing detail ticket cannot mint a fresh pointer for an eligible note", async t => {
  const { author, reviewer, input, query } = await fixture(t)
  await reviewer.change(await author.propose(input), "verify")
  assert.ok(await author.lookup(query))
  for (const missing of [null, undefined]) {
    assert.equal(await author.dispatch(query, item => item, missing), null)
    assert.equal(await author.expand(missing, query), null)
  }
})

test("a second npm installation receives the lesson code without the source project’s evidence", async t => {
  const { root, author, reviewer, input, query } = await fixture(t)
  const target = await fixture(t)
  // Stage only package inputs. Never pack the developer's working directory.
  for (const name of ["package.json", ".gitignore", "src"]) {
    await fs.cp(path.resolve(name), path.join(root, name), { recursive: true })
  }
  if ((await fs.readdir(".")).includes(".npmignore")) await fs.copyFile(".npmignore", path.join(root, ".npmignore"))
  const note = await author.propose(input)
  await reviewer.change(note, "verify")
  const pointer = await author.lookup(query)
  assert.equal(await author.expand(pointer, query), input.observation)
  await fs.mkdir(path.join(root, ".btrain"))
  await fs.writeFile(path.join(root, ".btrain", "private-trace.json"), JSON.stringify({ id: note.id }))

  const npm = async (...args) => (await promisify(execFile)("npm", [
    ...args, "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
  ], { cwd: target.root, env: { HOME: target.root, PATH: process.env.PATH } })).stdout
  const [pkg] = JSON.parse(await npm("pack", root, "--json"))
  const tarball = path.join(target.root, pkg.filename)
  const archive = gunzipSync(await fs.readFile(tarball))
  for (const marker of [note.id, input.check, input.observation]) {
    assert.equal(archive.includes(marker), false, "private evidence in package")
  }

  await npm("install", "--prefix", target.root, tarball)
  const installed = path.join(target.root, "node_modules", "btrain", "src", "brain_train", "harness", "lessons.mjs")
  const { lessonStore: installedStore } = await import(pathToFileURL(installed).href)
  const consumer = installedStore(target.opts)
  assert.equal(await consumer.lookup(query), null)
  const local = await consumer.propose({ ...input, source: target.input.source, observation: "consumer only" })
  await installedStore({ ...target.opts, actor: "beta" }).change(local, "verify")
  assert.equal(await consumer.expand(await consumer.lookup(query), query), "consumer only")
})

function promptFixture({ root, opts, policy, input }) {
  Object.assign(policy, { lessonPrompts: true, lessonPaths: ["state.js"] })
  const host = { ...opts, canPrompt: ({ actor, role, destination, claim }) =>
    destination === "local" && claim === opts.claim && actor === (role === "writer" ? "alpha" : "beta") }
  const rows = async () => JSON.parse(await fs.readFile(path.join(root, ".git/btrain-lessons/records.json"), "utf8"))
  const offer = { hook: "pre-handoff", change: () => input.source }
  return { host, rows, offer }
}

test("prompt and report opt-ins are independent and preserve every mandatory result", async t => {
  for (const lessonPrompts of [false, true]) for (const missedLessonReport of [false, true]) {
    const f = await fixture(t)
    const { host, offer, rows } = promptFixture(f)
    Object.assign(f.policy, { lessonPrompts, missedLessonReport, mode: "record", recall: false })
    let checks = 0, reads = 0, renders = 0
    const store = lessonStore(host)
    for (const code of [1, 0]) {
      const result = { code }
      assert.equal(await store.withLessonPrompt(() => { checks++; return result }, {
        ...offer, change: () => { reads++; return f.input.source },
        render: question => { renders++; assert.equal(question, "What should another project test after this change?"); return "propose a generic example" },
      }), result)
    }
    assert.equal(checks, 2)
    assert.equal(renders, Number(lessonPrompts))
    if (!lessonPrompts) {
      assert.equal(reads, 0)
      await assert.rejects(rows(), { code: "ENOENT" })
    } else {
      const state = await rows()
      assert.equal(state.prompts[0].response.choice, "generic")
      assert.deepEqual(state.notes, [])
      assert.equal(await store.lookup(f.query), null)
    }
  }
})

test("linked worktrees consume one offer even when its renderer fails", async t => {
  const f = await fixture(t)
  const { host, rows, offer } = promptFixture(f)
  const linked = path.join(f.root, "linked")
  await f.git("worktree", "add", "-qb", "topic", linked)
  let renders = 0
  const run = root => lessonStore({ ...host, root }).withLessonPrompt(() => 7, {
    ...offer, render() { renders++; throw new Error("private marker") },
  })
  assert.deepEqual(await Promise.all([run(f.root), run(linked)]), [7, 7])
  assert.equal(await run(f.root), 7)
  assert.equal(renders, 1)
  const [entry] = (await rows()).prompts
  assert.equal(entry.response, undefined)
  assert.equal(JSON.stringify(entry).includes("private marker"), false)
})

test("unattached, denied and disabled hooks never collect change evidence", async t => {
  const f = await fixture(t)
  const { host, rows, offer } = promptFixture(f)
  const plain = path.join(f.root, "unattached")
  await fs.mkdir(plain)
  let reads = 0
  for (const patch of [
    { root: null }, { root: plain }, { actor: "" }, { claim: "" }, { canPrompt: undefined },
    { canPrompt: () => false }, { canCapture: () => false }, { canPrompt: async () => true },
    ...[{ capture: false }, { mode: "off" }, { destinations: ["hosted"] }, { lessonPrompts: false }]
      .map(fields => ({ policy: () => ({ ...f.policy, ...fields }) })),
  ]) {
    const store = lessonStore({ ...host, ...patch })
    await store.withLessonPrompt(() => true, { ...offer, change: () => { reads++; return f.input.source }, render: () => {} })
  }
  assert.equal(reads, 0)
  await assert.rejects(rows(), { code: "ENOENT" })
})

test("eligibility, skipped offers, manual decisions and reviewer flags stay separate", async t => {
  const f = await fixture(t)
  const { host, rows, offer } = promptFixture(f)
  const writer = lessonStore(host)
  const reviewer = lessonStore({ ...host, actor: "beta" })
  let renders = 0
  const skip = { ...offer, render: () => { renders++ } }
  f.policy.lessonPaths = ["parser/"]
  await writer.withLessonPrompt(() => 0, skip)
  await assert.rejects(rows(), { code: "ENOENT" })
  f.policy.lessonCategories = ["evaluation"]
  const change = () => ({ ...f.input.source, category: "evaluation" })
  await reviewer.withLessonPrompt(() => 0, { ...skip, change })
  assert.equal(renders, 0)
  await writer.withLessonPrompt(() => 0, { ...skip, change })
  assert.equal(renders, 1)
  assert.equal((await rows()).prompts[0].response, undefined)
  const flag = { hook: "reflect", change, flag: true }
  await writer.withLessonPrompt(() => 0, flag)
  assert.equal((await rows()).prompts[0].flag, undefined)
  await reviewer.withLessonPrompt(() => 0, flag)
  await reviewer.withLessonPrompt(() => 0, flag)
  await writer.withLessonPrompt(() => 0, { ...offer, change, response: "dismiss" })
  await writer.withLessonPrompt(() => 0, { ...offer, change, response: "generic" })
  const state = await rows()
  assert.equal(state.prompts.length, 1)
  assert.equal(state.prompts[0].response.choice, "dismiss")
  assert.equal(state.prompts[0].flag.actor, "beta")
  assert.deepEqual(state.notes, [])
})

test("a changed revision keeps its reservation and a reused lane receives another", async t => {
  const f = await fixture(t)
  const { host, rows, offer } = promptFixture(f)
  let renders = 0
  const run = options => lessonStore(options).withLessonPrompt(() => 0, {
    ...offer, render: () => { renders++; return "local only" },
  })
  await run(host)
  await f.git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", "new version")
  f.input.source.revision = await f.git("rev-parse", "HEAD")
  await run(host)
  assert.equal(renders, 1)
  await run({ ...host, claim: "new-claim", canPrompt: () => true })
  assert.equal(renders, 2)
  assert.deepEqual((await rows()).prompts.map(r => r.response.choice), ["local", "local"])
})

test("failure before reservation, revocation, timeout and purge preserve the original checks", async t => {
  const f = await fixture(t)
  const { host, rows, offer } = promptFixture(f)
  const store = lessonStore({ ...host, canPurge: () => true })
  const failure = new Error("mandatory failure")
  await assert.rejects(store.withLessonPrompt(() => { throw failure }, offer), error => error === failure)
  assert.equal(await store.withLessonPrompt(() => 1, { ...offer, change: () => { throw failure } }), 1)
  await assert.rejects(rows(), { code: "ENOENT" })
  let resume
  const stalled = new Promise(resolve => { resume = resolve })
  const result = await store.withLessonPrompt(() => 1, { ...offer, render: () => stalled, timeoutMs: 800 })
  assert.equal(result, 1)
  resume("nothing transferable")
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await rows()).prompts[0].response, undefined)
  f.policy.lessonPrompts = false
  await store.withLessonPrompt(() => 0, { ...offer, response: "local" })
  assert.equal((await rows()).prompts[0].response, undefined)
  await store.purge()
  assert.equal((await rows()).prompts, undefined)
})

test("a revoked response stays unanswered and optional errors never leak into mandatory output", async t => {
  const f = await fixture(t)
  const { host, rows, offer } = promptFixture(f)
  const store = lessonStore(host)
  const result = await store.withLessonPrompt(() => "original", {
    ...offer, render: () => { f.policy.version = "v2"; return "nothing transferable" },
  })
  assert.equal(result, "original")
  assert.equal((await rows()).prompts[0].response, undefined)
  const file = path.join(f.root, ".git/btrain-lessons/records.json")
  await fs.writeFile(file, "private unreadable marker")
  let renders = 0
  assert.equal(await store.withLessonPrompt(() => 3, { ...offer, render() { renders++ } }), 3)
  assert.equal(renders, 0)
  assert.equal(await fs.readFile(file, "utf8"), "private unreadable marker")
})

for (const phase of ["before", "after"]) {
  test("process exit " + phase + " reservation preserves the once-per-claim rule", async t => {
    const f = await fixture(t)
    const { host, rows, offer } = promptFixture(f)
    const module = new URL("../src/brain_train/harness/lessons.mjs", import.meta.url).href
    const script = `
      import { lessonStore } from ${JSON.stringify(module)}
      const store = lessonStore({
        root: process.cwd(), claim: "c1", actor: "alpha", policy: () => (${JSON.stringify(f.policy)}),
        canCapture: () => true, canPrompt: () => true,
      })
      await store.withLessonPrompt(() => 0, {
        hook: "pre-handoff", timeoutMs: 5000,
        change() {
          if (process.argv[1] === "before") process.exit(75)
          return ${JSON.stringify(f.input.source)}
        },
        render() { process.exit(76) },
      })
    `
    await assert.rejects(promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, phase],
      { cwd: f.root }), { code: phase === "before" ? 75 : 76 })
    let renders = 0
    await lessonStore(host).withLessonPrompt(() => 0, { ...offer, render() { renders++ } })
    assert.equal(renders, phase === "before" ? 1 : 0)
    assert.equal((await rows()).prompts[0].response, undefined)
  })
}

test("timed out authorization releases the store lock before the callback settles", async t => {
  const f = await fixture(t)
  const { host, rows, offer } = promptFixture(f)
  const lock = path.join(f.root, ".git/btrain-lessons/records.json.lock")
  let release, blocked = false
  const pending = new Promise(resolve => { release = resolve })
  const store = lessonStore({ ...host, canCapture: async () => {
    if (!await fs.stat(lock).catch(() => null)) return true
    blocked = true
    return pending
  } })
  try {
    assert.equal(await store.withLessonPrompt(() => 2, { ...offer, render: () => {}, timeoutMs: 800 }), 2)
    assert.equal(blocked, true)
    for (let i = 0; i < 30 && await fs.stat(lock).catch(() => null); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await assert.rejects(fs.stat(lock), { code: "ENOENT" })
    await assert.rejects(rows(), { code: "ENOENT" })
    await f.author.propose(f.input)
    assert.equal((await rows()).notes.length, 1)
  } finally {
    release(true)
  }
})

async function nominationFixture(t, reply = "local only") {
  const f = await fixture(t)
  const { host, rows, offer } = promptFixture(f)
  const outcome = { kind: "verified-work", id: "result-1", claim: host.claim, source: { ...f.input.source }, conflict: false }
  const store = (actor, extra) => lessonStore({ ...host, actor, workOutcome: () => outcome,
    canVerify: () => true, ...extra })
  const writer = store("alpha")
  const reviewer = store("beta")
  const verifier = store("gamma")
  await writer.withLessonPrompt(() => 0, { ...offer, render: () => reply })
  const flag = () => reviewer.withLessonPrompt(() => 0, { ...offer, hook: "reflect", flag: true })
  return { ...f, host, rows, store, writer, reviewer, verifier, flag, outcome }
}

test("verified work creates one private nomination and requires a separate lesson reviewer", async t => {
  const { writer, reviewer, verifier, rows, flag, input, query, outcome } = await nominationFixture(t, "propose a generic example")
  const first = await writer.nominateVerified(input, "writer")
  await flag()
  const second = await reviewer.nominateVerified(input, "reviewer")
  assert.deepEqual(first, second)
  const state = await rows()
  assert.equal(state.notes.length, 1)
  assert.equal(state.notes[0].status, "draft")
  assert.equal(state.notes[0].outcomeId, outcome.id)
  assert.equal(await writer.lookup(query), null)
  await assert.rejects(writer.change(first, "verify"))
  await assert.rejects(reviewer.change(first, "verify"))
  await verifier.change(first, "verify")
  const pointer = await writer.lookup(query)
  assert.ok(pointer)
  outcome.conflict = true
  assert.equal(await writer.expand(pointer, query), null)
  assert.equal(await writer.lookup(query), null)
})

test("a missed lesson flag has its own authority even when the writer dismisses", async t => {
  const { writer, reviewer, verifier, rows, flag, input, policy } = await nominationFixture(t, "nothing transferable")
  await assert.rejects(writer.nominateVerified(input, "writer"))
  await assert.rejects(reviewer.nominateVerified(input, "reviewer"))
  await flag()
  const ref = await reviewer.nominateVerified(input, "reviewer")
  await assert.rejects(reviewer.change(ref, "verify"))
  const checked = await verifier.change(ref, "verify")
  Object.assign(policy, { capture: false, mode: "off", lessonPrompts: false })
  await reviewer.change(checked, "withdraw")
  const state = await rows()
  assert.equal(state.notes[0].status, "withdrawn")
  assert.equal(state.prompts[0].response.choice, "dismiss")
  assert.ok(!JSON.stringify(state).includes(input.observation))
})

test("missing, mismatched or conflicting work and merge alone cannot support a nomination", async t => {
  const { store, input, rows, outcome, writer, git } = await nominationFixture(t)
  for (const proof of [undefined, true, { ...outcome, kind: "merge" }, { ...outcome, kind: "peer-approval" },
    { ...outcome, kind: "passed" }, { ...outcome, conflict: true }, { ...outcome, claim: "other" },
    { ...outcome, source: { ...input.source, fingerprint: "f".repeat(64) } },
    { ...outcome, source: { ...input.source, revision: "a".repeat(40) } }]) {
    await assert.rejects(store("alpha", { workOutcome: () => proof }).nominateVerified({ ...input, outcome }, "writer"))
  }
  await assert.rejects(store("alpha", { canPrompt: () => false }).nominateVerified(input, "writer"))
  await assert.rejects(store("alpha", { claim: "reused", canPrompt: () => true,
    workOutcome: () => ({ ...outcome, claim: "reused" }) }).nominateVerified(input, "writer"))
  await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", "changed revision")
  await assert.rejects(writer.nominateVerified(input, "writer"))
  assert.equal((await rows()).notes.length, 0)
})

test("a nomination cannot outlive its evidence or be downgraded to direct capture", async t => {
  const { writer, verifier, store, rows, input, outcome, policy } = await nominationFixture(t)
  let calls = 0
  const changing = store("alpha", { workOutcome: () => ++calls === 1 ? outcome : undefined })
  await assert.rejects(changing.nominateVerified(input, "writer"))
  assert.equal((await rows()).notes.length, 0)
  await assert.rejects(writer.propose(input))
  await assert.rejects(writer.nominateVerified(input, "other"))
  await assert.rejects(writer.nominateVerified({ ...input, expires: Date.now() - 1 }, "writer"))
  policy.lessonPaths = []
  await assert.rejects(writer.nominateVerified(input, "writer"))
  policy.lessonPaths = ["state.js"]
  const ref = await writer.nominateVerified(input, "writer")
  outcome.id = "replacement"
  await assert.rejects(verifier.change(ref, "verify"))
  outcome.id = "result-1"
  const rejected = await verifier.change(ref, "reject")
  await assert.rejects(writer.nominateVerified(input, "writer"))
  await assert.rejects(writer.nominateVerified({ ...input, check: "new" }, "writer"))
  assert.equal((await rows()).notes[0].id, rejected.id)
})

test("equivalent work across claims uses independent outcome IDs or direct FR8 evidence", async t => {
  for (const direct of [false, true]) {
    const { host, writer, verifier, input, outcome, rows } = await nominationFixture(t)
    const original = await verifier.change(await writer.nominateVerified(input, "writer"), "verify")
    const other = { ...host, claim: "second", canPrompt: () => true, canVerify: () => true,
      workOutcome: ({ claim }) => claim === outcome.claim ? outcome : { ...outcome, claim, id: "result-2" } }
    const contributor = lessonStore(other)
    const independent = lessonStore({ ...other, actor: "delta" })
    if (!direct) await contributor.withLessonPrompt(() => 0, { hook: "pre-handoff",
      change: () => input.source, render: () => "local only" })
    const ref = direct ? await contributor.propose(input) : await contributor.nominateVerified(input, "writer")
    outcome.conflict = true
    await assert.rejects(independent.change(ref, "verify"))
    outcome.conflict = false
    assert.deepEqual(await independent.change(ref, "verify"), original)
    assert.equal((await rows()).notes.filter(n => n.status === "verified").length, 1)
    if (direct) continue
    await assert.rejects(contributor.nominateVerified(input, "writer"))
    const now = Date.now
    t.mock.method(Date, "now", () => now() + 200_000)
    const renewal = { ...input, expires: Date.now() + 100_000 }
    await assert.rejects(contributor.nominateVerified({ ...renewal, check: "changed" }, "writer"))
    const draft = await contributor.nominateVerified(renewal, "writer")
    assert.deepEqual(draft, { id: ref.id, version: ref.version + 2 })
    await assert.rejects(contributor.change(draft, "verify"))
    await independent.change(draft, "verify")
    assert.equal((await rows()).notes.find(n => n.id === draft.id).status, "verified")
    t.mock.restoreAll()
  }
})

test("expired prompted nominations renew only as drafts with fresh work and separate approval", async t => {
  const { writer, verifier, input, query, outcome } = await nominationFixture(t)
  const original = await verifier.change(await writer.nominateVerified(input, "writer"), "verify")
  const pointer = await writer.lookup(query)
  assert.ok(pointer)
  const now = Date.now
  t.mock.method(Date, "now", () => now() + 200_000)
  const renewal = { ...input, expires: Date.now() + 100_000 }
  outcome.conflict = true
  await assert.rejects(writer.nominateVerified(renewal, "writer"))
  outcome.conflict = false
  const renewed = await writer.nominateVerified(renewal, "writer")
  assert.deepEqual(renewed, { id: original.id, version: original.version + 1 })
  assert.deepEqual(await writer.nominateVerified(renewal, "writer"), renewed)
  await assert.rejects(writer.change(renewed, "verify"))
  assert.equal(await writer.lookup(query), null)
  await verifier.change(renewed, "verify")
  assert.ok(await writer.lookup(query))
  assert.equal(await writer.expand(pointer, query), null)
})

const day = 86_400_000
async function reportFixture(t) {
  const f = await fixture(t)
  const { host, offer, rows } = promptFixture(f)
  await lessonStore(host).withLessonPrompt(() => 0, { ...offer, render: () => "nothing transferable" })
  Object.assign(f.policy, { lessonPrompts: false, missedLessonReport: true, reportSources: ["tests"],
    reportClaims: ["c1"], reportMaintainer: "lee" })
  const item = { id: "outside", category: "evaluation", ...f.input.source }
  const calls = []
  const feed = { history: "a", items: [item], complete: true }
  const options = { ...host, actor: "lee", canReport: grant => grant.destination === "local",
    historyVersion: () => feed.history, scanChanges: request => {
      calls.push(request)
      return { through: request.to, complete: feed.complete, items: feed.items }
    } }
  const reconcile = (now, extra) => lessonStore({ ...options, ...extra }).reconcileLessons("tests", now)
  return { ...f, feed, calls, item, reconcile, rows, options }
}

test("report checkpoint catches up across long gaps and merges verified aliases without touching dismissal", async t => {
  const { feed, calls, item, reconcile, rows } = await reportFixture(t)
  feed.items.push({ ...item }, { ...item, id: "internal", claim: "c1", verifiedLink: true })
  const start = 20 * day
  const initial = await reconcile(start)
  assert.equal(initial.from, start - 7 * day)
  assert.equal(initial.through, start)
  assert.equal(initial.incomplete, false)
  assert.equal(initial.distinct, 2)
  assert.equal((await reconcile(start)).distinct, 2)
  feed.complete = false
  const gap = await reconcile(40 * day)
  assert.equal(gap.incomplete, true)
  assert.equal(gap.through, start)
  feed.complete = true
  feed.items = [{ ...item, claim: "c1", verifiedLink: true }]
  assert.equal((await reconcile(41 * day)).distinct, 1)
  assert.equal(calls.at(-1).from, start)
  const state = await rows()
  assert.equal(state.prompts[0].response.choice, "dismiss")
  assert.equal(state.coverage[0].through, 41 * day)
  assert.equal(state.coverage[0].items.length, 2)
  assert.equal(state.coverage[0].items[0].claim, "c1")
})

test("report repairs rewritten history and filters from the original start, never labels unknown work complete", async t => {
  const { feed, calls, item, reconcile, rows, policy } = await reportFixture(t)
  await reconcile(20 * day)
  feed.items = [{ ...item, id: undefined }]
  const unknown = await reconcile(31 * day)
  assert.equal(unknown.incomplete, true)
  assert.equal(unknown.through, 20 * day)
  assert.equal(unknown.distinct, null)
  assert.equal((await rows()).coverage[0].items.length, 1)
  feed.items = [{ ...item, revision: "a".repeat(40) }]
  feed.history = "rewritten"
  feed.complete = false
  const failed = await reconcile(32 * day)
  assert.equal(failed.reason, "history")
  assert.equal(failed.through, 13 * day)
  assert.equal(calls.at(-1).from, 13 * day)
  feed.complete = true
  assert.equal((await reconcile(33 * day)).incomplete, false)
  assert.equal(calls.at(-1).from, 13 * day)
  assert.equal((await rows()).coverage[0].items[0].revision, "a".repeat(40))
  policy.reportCategories = ["retrieval"]
  const filtered = await reconcile(34 * day)
  assert.equal(calls.at(-1).from, 13 * day)
  assert.equal(filtered.reason, "filters")
  assert.equal(filtered.distinct, 0)
})

test("report requires current local grants before scanning and publishing, and never persists scanner errors", async t => {
  const { reconcile, policy, calls, rows } = await reportFixture(t)
  policy.missedLessonReport = false
  assert.equal(await reconcile(20 * day), null)
  policy.missedLessonReport = true
  assert.equal(await reconcile(20 * day, { canReport: () => false }), null)
  assert.equal(await reconcile(20 * day, { actor: "other" }), null)
  assert.equal(calls.length, 0)
  assert.equal(await reconcile(20 * day, { scanChanges: ({ to }) => {
    policy.missedLessonReport = false
    return { through: to, items: [], complete: true }
  } }), null)
  assert.equal((await rows()).coverage[0].through, 13 * day)
  policy.missedLessonReport = true
  const gap = await reconcile(20 * day, { scanChanges: () => { throw Error("private-marker") } })
  assert.equal(gap.incomplete, true)
  assert.equal(gap.distinct, null)
  assert.ok(!JSON.stringify([gap, await rows()]).includes("private-marker"))
  await reconcile(31 * day)
  assert.equal(calls.at(-1).from, 13 * day)
})

test("report refuses stale completions across concurrent scans and purge", async t => {
  const { reconcile, rows, opts } = await reportFixture(t)
  for (const purge of [false, true]) {
    let release, ready
    const waiting = new Promise(resolve => { ready = resolve })
    const old = reconcile(25 * day, { scanChanges: async ({ to }) => {
      ready()
      await new Promise(resolve => { release = resolve })
      return { complete: true, through: to, items: [] }
    } })
    await waiting
    if (purge) await lessonStore({ ...opts, canPurge: () => true }).purge()
    else assert.equal((await reconcile(24 * day)).distinct, 1)
    release()
    assert.equal(await old, null)
    assert.equal((await rows()).coverage?.[0]?.items.length, purge ? undefined : 1)
  }
})

test("report never advances through a partial scan, ambiguous attachment or moving history", async t => {
  const { reconcile, feed, rows, item } = await reportFixture(t)
  await reconcile(20 * day)
  for (const invalid of [{ ...item, claim: "c1" }, { ...item, verifiedLink: true, claim: "other" },
    { ...item, fingerprint: "broken" }, { ...item, category: "" }]) {
    feed.items = [invalid]
    assert.equal((await reconcile(21 * day)).incomplete, true)
  }
  const result = await reconcile(22 * day, { scanChanges: ({ to }) => {
    feed.history = "moved"
    return { through: to, complete: true, items: [] }
  } })
  assert.equal(result.incomplete, true)
  assert.equal(result.through, 13 * day)
  const state = await rows()
  assert.equal(state.coverage[0].through, 20 * day)
  assert.equal(state.coverage[0].items.length, 1)
})

test("local report groups verified claims across sources but never infers links by fingerprint", async t => {
  const { policy, options, item } = await reportFixture(t)
  policy.reportSources.push("other")
  const report = await lessonStore({ ...options, scanChanges: ({ to }) => ({ complete: true, through: to,
    items: [item, { ...item, id: "bound", claim: "c1", verifiedLink: true }] }),
    localReceipt: ({ claim }) => ({ claim, reviewMs: 12, raw: "private-marker" })
  }).reportLessons(["tests", "other", "tests"], { sample: 1 })
  assert.equal(report.coverage.length, 2)
  assert.equal(report.changes.distinct, 3)
  assert.equal(report.changes.neverPrompted, 2)
  assert.equal(report.changes.dismissed, 1)
  assert.deepEqual(report.noise, { dismissalSample: ["c1"], reviewMs: 12 })
  assert.ok(!/private-marker|state.js|fingerprint|alpha|secret-example/.test(JSON.stringify(report)))
})

test("local report withholds totals across a gap and refuses changed or missing grants", async t => {
  const { policy, options, calls, rows, feed } = await reportFixture(t)
  const original = await rows()
  const store = lessonStore(options)
  policy.missedLessonReport = false
  assert.equal(await store.reportLessons(["tests"]), null)
  policy.missedLessonReport = true
  assert.equal(await store.reportLessons([]), null)
  assert.equal(await store.reportLessons(["tests", "unauthorized"]), null)
  assert.equal(calls.length, 0)
  assert.deepEqual(await rows(), original)
  feed.complete = false
  const gap = await store.reportLessons(["tests"])
  assert.equal(gap.incomplete, true)
  assert.equal(gap.changes, null)
  assert.equal(gap.nominations, null)
  assert.equal(gap.followUp[0].assignee, "lee")
  assert.equal(gap.followUp[0].action, "rescan")
  feed.complete = true
  feed.items = [{ ...feed.items[0], claim: "c1", verifiedLink: true }]
  const revoked = lessonStore({ ...options, localReceipt: () => { policy.reportClaims = []; return {} } })
  assert.equal(await revoked.reportLessons(["tests"]), null)
})

test("local report routes unanswered and stale work and exposes only local receipt status", async t => {
  const f = await nominationFixture(t, "propose a generic example")
  const ref = await f.writer.nominateVerified(f.input, "writer")
  const skipped = lessonStore({ ...f.host, claim: "c2", canPrompt: () => true })
  await skipped.withLessonPrompt(() => 0, { hook: "pre-handoff", change: () => f.input.source, render: () => undefined })
  Object.assign(f.policy, { missedLessonReport: true, reportMaintainer: "lee", reportSources: ["tests"],
    reportClaims: ["c1", "c2"] })
  const report = extra => lessonStore({ ...f.host, actor: "lee", canReport: () => true,
    workOutcome: () => f.outcome, historyVersion: () => "v1",
    scanChanges: ({ to }) => ({ through: to, complete: true, items: ["c1", "c2"].map(claim =>
      ({ ...f.input.source, claim, id: claim, category: "evaluation", verifiedLink: true })) }), ...extra
  }).reportLessons(["tests"])
  const pending = await report()
  assert.equal(pending.nominations.pending, 1)
  assert.equal(pending.changes.unanswered, 1)
  assert.equal(pending.proposals.unknown, 1)
  assert.equal(pending.proposals.awaitingReview, 0)
  const queued = await report({ localReceipt: ({ claim }) => claim === "c1" ? { claim, status: "awaitingReview" } : null })
  assert.equal(queued.proposals.awaitingReview, 1)
  assert.equal(pending.followUp[0].claim, "c2")
  const verified = await f.verifier.change(ref, "verify")
  const result = await report({ localReceipt: ({ claim }) => claim === "c1" ?
    { claim, status: "awaitingPronto", reviewMs: 25, draft: "private-marker" } : null })
  assert.equal(result.nominations.verified, 1)
  assert.equal(result.proposals.awaitingPronto, 1)
  assert.ok(!/private-marker|secret-example|state.js|result-1/.test(JSON.stringify(result)))
  f.outcome.conflict = true
  const stale = await report()
  assert.equal(stale.nominations.stale, 1)
  assert.ok(stale.followUp.some(r => r.claim === "c1" && r.assignee === "lee" && r.action === "revalidate"))
  await f.writer.change(verified, "withdraw")
  f.outcome.conflict = false
  const retired = await report({ localReceipt: ({ claim }) => claim === "c1" ?
    { claim, status: "awaitingPronto" } : null })
  assert.equal(retired.nominations.withdrawn, 1)
  assert.equal(retired.proposals.stale, 1)
  assert.ok(retired.followUp.some(r => r.claim === "c1" && r.assignee === "lee" && r.action === "review-retirement"))
})

test("local report isolates clones, excluded claims, receipts, diagnostics and external identifiers", async t => {
  const { options, item, policy, input } = await reportFixture(t)
  const clone = await fixture(t)
  const seen = []
  const host = { ...options, scanChanges: ({ to }) => ({ through: to, complete: true,
    items: [{ ...item, claim: "c1", verifiedLink: true }] }),
    localReceipt: ({ claim }) => { seen.push(claim); return { claim: "hidden", status: "replayed" } } }
  const other = await lessonStore({ ...host, root: clone.root }).reportLessons(["tests"])
  assert.equal(other.changes.dismissed, 0)
  assert.equal(other.changes.neverPrompted, 1)
  assert.equal(other.proposals.replayed, 0)
  assert.deepEqual(seen, ["c1"])
  policy.reportClaims = []
  const external = await lessonStore(options).reportLessons(["tests"])
  assert.equal(external.changes.dismissed, 0)
  assert.deepEqual(external.decisions, [{ source: "tests", id: item.id, disposition: "neverPrompted" }])
  const gap = await lessonStore({ ...options, scanChanges: () => { throw Error(input.observation) } }).reportLessons(["tests"])
  assert.ok(!JSON.stringify([other, external, gap]).includes(input.observation))
})

test("local report includes direct nominations and marks obsolete generic proposals stale", async t => {
  const { options, policy, item, input } = await reportFixture(t)
  policy.reportClaims.push("direct", "generic")
  const direct = lessonStore({ ...options, claim: "direct" })
  await direct.propose(input)
  policy.lessonPrompts = true
  await lessonStore({ ...options, claim: "generic", canPrompt: () => true }).withLessonPrompt(() => 0,
    { hook: "pre-handoff", change: () => input.source, render: () => "propose a generic example" })
  const report = await lessonStore({ ...options, scanChanges: ({ to }) => ({ complete: true, through: to, items: [
    { ...item, id: "1", claim: "direct", verifiedLink: true },
    { ...item, id: "2", claim: "generic", verifiedLink: true, fingerprint: "b".repeat(64) }
  ] }) }).reportLessons(["tests"])
  assert.equal(report.nominations.pending, 1)
  assert.equal(report.proposals.stale, 1)
  assert.ok(report.followUp.some(r => r.claim === "generic" && r.action === "revalidate"))
})

test("local report counts retired direct nominations without retaining claim or evidence text", async t => {
  const { options, item, input, policy, rows } = await reportFixture(t)
  const claim = "private-direct"
  policy.reportClaims = [claim]
  const writer = lessonStore({ ...options, claim })
  const reviewer = lessonStore({ ...options, claim, actor: "reviewer", canVerify: () => true })
  const report = lessonStore({ ...options, scanChanges: ({ to }) => ({ complete: true, through: to,
    items: [{ ...item, claim, verifiedLink: true }] }) })
  await writer.change(await writer.propose(input), "withdraw")
  await reviewer.change(await writer.propose({ ...input, check: "separate" }), "reject")
  const notes = JSON.stringify((await rows()).notes)
  assert.ok(!notes.includes(claim) && !notes.includes(input.observation))
  const result = await report.reportLessons(["tests"])
  assert.equal(result.nominations.withdrawn, 1)
  assert.equal(result.nominations.rejected, 1)
})

test("local report suppresses dispositions after a concurrent purge or newer snapshot during receipt lookup", async t => {
  const { writeFileSync, readFileSync } = await import("node:fs")
  for (const change of ["purge", "ticket", "response"]) {
    const { root, options, item } = await reportFixture(t)
    const file = path.join(root, ".git/btrain-lessons/records.json")
    const store = lessonStore({ ...options, scanChanges: ({ to }) => ({ complete: true, through: to,
      items: [{ ...item, claim: "c1", verifiedLink: true }] }),
      localReceipt: ({ claim }) => {
        const state = JSON.parse(readFileSync(file, "utf8"))
        if (change === "purge") Object.assign(state, { store: "replacement", coverage: [], prompts: [] })
        if (change === "ticket") state.coverage[0].ticket = "new"
        if (change === "response") delete state.prompts[0].response
        writeFileSync(file, JSON.stringify(state))
        return { claim, reviewMs: 5 }
      } })
    assert.equal(await store.reportLessons(["tests"]), null)
  }
})

test("local report validates a duplicate approval without counting the canonical claim", async t => {
  const { writer, verifier, policy, host, outcome, input } = await nominationFixture(t)
  const canonical = await verifier.change(await writer.nominateVerified(input, "writer"), "verify")
  const claim = "second"
  const proof = { ...outcome, claim, id: "second-proof" }
  const other = { ...host, claim, canPrompt: () => true, canVerify: () => true,
    workOutcome: request => request.claim === claim ? proof : outcome }
  const contributor = lessonStore(other)
  await contributor.withLessonPrompt(() => 0, { hook: "pre-handoff",
    change: () => input.source, render: () => "propose a generic example" })
  const draft = await contributor.nominateVerified(input, "writer")
  assert.deepEqual(await lessonStore({ ...other, actor: "delta" }).change(draft, "verify"), canonical)
  Object.assign(policy, { missedLessonReport: true, reportMaintainer: "lee", reportSources: ["tests"],
    reportClaims: [claim] })
  const report = () => lessonStore({ ...other, actor: "lee", canReport: () => true, historyVersion: () => "a",
    scanChanges: ({ to }) => ({ complete: true, through: to, items: [
      { ...input.source, id: "bound", category: "evaluation", claim, verifiedLink: true }] }),
    localReceipt: () => ({ claim, status: "awaitingPronto" }) }).reportLessons(["tests"])
  const valid = await report()
  assert.equal(valid.nominations.verified, 1)
  assert.equal(valid.nominations.stale, 0)
  assert.equal(valid.proposals.awaitingPronto, 1)
  assert.deepEqual(valid.followUp, [])
  proof.conflict = true
  assert.equal((await report()).nominations.stale, 1)
  proof.conflict = false
  await writer.change(canonical, "withdraw")
  assert.equal((await report()).nominations.stale, 1)
})

test("T29 synthetic local report finds a missed nomination alongside a dismissal", async t => {
  const { options, item, rows } = await reportFixture(t)
  const report = await lessonStore({ ...options, scanChanges: ({ to }) => ({
    through: to, complete: true, items: [item, { ...item, id: "dismissal", claim: "c1", verifiedLink: true }]
  }) }).reportLessons(["tests"])
  assert.equal(report.incomplete, false)
  assert.deepEqual(report.decisions.filter(row => row.disposition === "neverPrompted"),
    [{ source: "tests", id: "outside", disposition: "neverPrompted" }])
  assert.equal(report.changes.dismissed, 1)
  assert.equal((await rows()).notes.length, 0)
})
