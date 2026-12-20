import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { listFiles, parseFrontmatter } from "./helpers/skill-files.mjs"

// Reverse-engineering skills that btrain bundles. `btrain init` and
// `btrain sync-skills` copy both surfaces, so a skill that differs between
// them reaches Claude and Codex as two different instructions.
// `reverse-engineer-anything` is vendored from morluto/rea under MIT;
// `clean-room-rebuild` is btrain's own and builds on it.
const SKILLS = ["reverse-engineer-anything", "clean-room-rebuild"]
const SURFACES = [".claude/skills", ".agents/skills"]

// Git blob SHA-1 of each vendored file in morluto/rea at c9aecde (the tree
// object, fetched from the GitHub API). VENDORED.md says not to edit these
// files; a matching edit on both surfaces would pass the surface check, so
// pin them to upstream directly. Upstream's SKILL.md ships verbatim as
// references/upstream-SKILL.md behind a btrain-owned SKILL.md that excludes
// rebuilds, so an agent that asks to "reverse engineer X and rebuild it"
// reaches clean-room-rebuild's legal gate instead of this skill.
const UPSTREAM_SKILL = "references/upstream-SKILL.md"
const VENDORED_BLOBS = {
  [UPSTREAM_SKILL]: "63f16b9780979e9ecf4beae4b5de510d355e23a1",
  "LICENSE": "2d476d24fa5a9ae2ab35e5fd121494049eb2ee5d",
  "references/android-applications.md": "896f15f85efaa03503eacfd598bed7db6bf791ea",
  "references/connection-and-recovery.md": "ed8393bd9a020f7a31adfa050e47b3d673db7580",
  "references/evidence-workflows.md": "c651287f3e8f7aa5b368c2ec9356b0c6f4a8807e",
  "references/javascript-applications.md": "29b4718fefdc0abcba74910199be83b8f7242393",
  "references/native-and-artifacts.md": "e2f3230dbc9f7b0ce14754453ca7cca69a69697b",
  "references/runtime-observation.md": "3e16a3e19e0957a5c4cf3660e2bca96f78062290",
}

// Files btrain writes itself inside the vendored directory.
const BTRAIN_OWNED = ["SKILL.md", "VENDORED.md"]

const gitBlobSha = (content) =>
  createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex")

const read = (name, file = "SKILL.md") => fs.readFile(path.resolve(SURFACES[0], name, file), "utf8")

describe("bundled reverse-engineering skills", () => {
  for (const name of SKILLS) {
    it(`${name} is byte-identical on both surfaces`, async () => {
      const [claudeDir, agentsDir] = SURFACES.map((surface) => path.resolve(surface, name))
      const claudeFiles = await listFiles(claudeDir)
      assert.ok(claudeFiles.includes("SKILL.md"), `${name}/SKILL.md must exist`)
      assert.deepEqual(await listFiles(agentsDir), claudeFiles, `${name} must ship the same files on both surfaces`)
      for (const file of claudeFiles) {
        const [claude, agents] = await Promise.all([
          fs.readFile(path.join(claudeDir, file)),
          fs.readFile(path.join(agentsDir, file)),
        ])
        assert.ok(claude.equals(agents), `${name}/${file} differs between ${SURFACES.join(" and ")}`)
      }
    })

    it(`${name} frontmatter has its name and a parseable description`, async () => {
      const fields = parseFrontmatter(await read(name))
      assert.ok(fields, "SKILL.md must open with a --- frontmatter block")
      assert.equal(fields.name?.value, name, "name must match the skill directory")
      assert.ok(fields.description?.value, "description must not be empty")
      if (!/^["'>|]/.test(fields.description.raw)) {
        // A plain YAML scalar cannot hold ": " or " #"; the harness would drop the skill.
        assert.doesNotMatch(fields.description.value, /: | #/, "quote the description or reword it")
      }
    })

    it(`${name} links only to files it ships`, async () => {
      const dir = path.resolve(SURFACES[0], name)
      const skillLinks = [...(await read(name)).matchAll(/\]\((?:\.\/)?(references\/[^)#\s]+)\)/g)]
      assert.ok(skillLinks.length > 0, `${name}/SKILL.md must link its references`)
      for (const file of (await listFiles(dir)).filter((f) => f.endsWith(".md"))) {
        const text = await fs.readFile(path.join(dir, file), "utf8")
        // Relative links only; skip URLs and in-page anchors. The verbatim
        // upstream SKILL.md keeps its links relative to the skill root.
        const base = file === UPSTREAM_SKILL ? dir : path.dirname(path.join(dir, file))
        for (const [, target] of text.matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)\)/g)) {
          const resolved = path.resolve(base, target)
          await assert.doesNotReject(fs.access(resolved), `${name}/${file} links to missing ${target}`)
        }
      }
    })
  }

  // MIT requires the copyright and permission notice to travel with every copy.
  it("reverse-engineer-anything matches upstream rea at the pinned commit", async () => {
    const dir = path.resolve(SURFACES[0], "reverse-engineer-anything")
    const shipped = (await listFiles(dir)).filter((file) => !BTRAIN_OWNED.includes(file))
    assert.deepEqual(shipped, Object.keys(VENDORED_BLOBS).sort(), "vendored file set changed")
    for (const [file, sha] of Object.entries(VENDORED_BLOBS)) {
      assert.equal(gitBlobSha(await fs.readFile(path.join(dir, file))), sha, `${file} differs from rea@c9aecde; do not edit vendored files`)
    }
  })

  it("reverse-engineer-anything keeps the upstream MIT notice and pinned commit", async () => {
    assert.match(await read("reverse-engineer-anything", "LICENSE"), /^MIT License\n\nCopyright \(c\) 2026 morluto/)
    const vendored = await read("reverse-engineer-anything", "VENDORED.md")
    assert.match(vendored, /commit\s+`[0-9a-f]{40}`/)
    assert.match(vendored, /`references\/upstream-SKILL\.md`/, "VENDORED.md must say where the upstream SKILL.md now lives")
    assert.match(vendored, /rea-agents@\d+\.\d+\.\d+/, "pin the npm version; @latest runs whatever npm serves")
    assert.doesNotMatch(vendored, /rea-agents@latest/)
    // `rea setup` installs a same-named personal copy with upstream's ungated
    // description beside the project copy; the warning must say to remove it
    // or skip it, not to re-sync the repo (which it never touched).
    assert.match(vendored, /rm -r ~\/\.claude\/skills\/reverse-engineer-anything/)
    assert.match(vendored, /--skill=false/)
    assert.doesNotMatch(vendored, /sync-skills/)
  })

  // Review P2: the upstream description triggers on "guide a reconstruction"
  // and its close-out says to build with normal coding tools, so an ungated
  // "reverse engineer X and rebuild it" could skip clean-room-rebuild's legal
  // gate. The btrain-owned SKILL.md is what the harness reads when it picks a
  // skill, so the exclusion has to live in its frontmatter.
  describe("reverse-engineer-anything is study-only", () => {
    it("excludes rebuilding in its description and points at clean-room-rebuild", async () => {
      const fields = parseFrontmatter(await read("reverse-engineer-anything"))
      const description = fields.description.value
      assert.match(description, /\bNot for\b.*\b(rebuild|reimplement)/i, "description must exclude rebuilding or reimplementing")
      assert.match(description, /clean-room-rebuild/, "description must send rebuild requests to clean-room-rebuild")
      assert.doesNotMatch(description, /guide a reconstruction/)
    })

    it("states the authorization scope before deferring to the upstream text", async () => {
      const text = await read("reverse-engineer-anything")
      const scope = text.search(/authorized to (study|analyze)/)
      const upstream = text.indexOf(`](${UPSTREAM_SKILL})`)
      assert.ok(scope !== -1, "SKILL.md must say the skill is for software you are authorized to analyze")
      assert.ok(upstream !== -1, "SKILL.md must link the pinned upstream text")
      assert.ok(scope < upstream, "the authorization scope must come before the upstream link")
      assert.match(text, /clean-room-rebuild/)
    })

    // Review finding 5 (fowler-culinary-site PR #16): the verbatim upstream
    // text says `rea-agents@latest`, and its recovery guide applies
    // `rea setup --yes` without `--skill=false`, which installs the ungated
    // personal copy. The btrain overrides must close both paths.
    it("overrides the upstream @latest tag with the same pin VENDORED.md uses", async () => {
      const text = await read("reverse-engineer-anything")
      const pin = (await read("reverse-engineer-anything", "VENDORED.md")).match(/rea-agents@(\d+\.\d+\.\d+)/)?.[1]
      assert.ok(pin, "VENDORED.md must pin a version")
      assert.match(text, new RegExp(`npx -y rea-agents@${pin.replaceAll(".", "\\.")}`), "SKILL.md must use the VENDORED.md pin")
      assert.match(text, /rea-agents@latest/, "SKILL.md must name the upstream tag it overrides")
    })

    it("forbids agents from running rea setup and names --skill=false for the operator", async () => {
      const text = await read("reverse-engineer-anything")
      assert.match(text, /An agent never runs `rea setup`/)
      assert.match(text, /--skill=false/)
    })

    // The vendored upstream SKILL.md now lives under references/, so its
    // file-relative links point at references/references/. SKILL.md must
    // give every guide's real path.
    it("links every vendored guide from the btrain SKILL.md", async () => {
      const text = await read("reverse-engineer-anything")
      const guides = Object.keys(VENDORED_BLOBS).filter((file) => file.startsWith("references/") && file !== UPSTREAM_SKILL)
      for (const guide of guides) {
        assert.ok(text.includes(`](${guide})`), `SKILL.md must link ${guide}`)
      }
      assert.doesNotMatch(await read("reverse-engineer-anything", "VENDORED.md"), /moved so its links stay\s+relative to this skill's root/)
    })
  })

  describe("clean-room-rebuild keeps the wall", () => {
    it("separates the study side from the build side", async () => {
      const text = await read("clean-room-rebuild")
      assert.match(text, /One agent may not hold both roles for the same target/)
      assert.match(text, /The build session must not see the target/)
    })

    it("gates on the terms of service before any observation", async () => {
      const text = await read("clean-room-rebuild")
      const gate = text.indexOf("](references/legal-gate.md)")
      const observe = text.indexOf("### Phase 1.")
      assert.ok(gate !== -1, "SKILL.md must link the legal gate")
      assert.ok(observe !== -1, "SKILL.md must have a Phase 1 heading")
      assert.ok(gate < observe, "the legal gate must come before observation")
      assert.match(await read("clean-room-rebuild", "references/legal-gate.md"), /forbid reverse engineering/)
    })

    it("forbids circumvention and never commits a raw capture", async () => {
      const text = await read("clean-room-rebuild")
      assert.match(text, /Never bypass auth/)
      assert.match(text, /Never commit a raw HAR/)
    })

    it("keeps circumvention a hard stop that no human decision overrides", async () => {
      assert.match(await read("clean-room-rebuild"), /A human decision never unlocks the circumvention rule/)
      assert.match(await read("clean-room-rebuild", "references/legal-gate.md"), /No human decision overrides it/)
      assert.match(await read("clean-room-rebuild", "references/legal-gate.md"), /auth, rate limits, bot detection, DRM, or a license check\? \| \| \*\*hard stop\*\* if yes \|/)
    })

    it("gives the study and build sides lock sets that do not overlap", async () => {
      const text = await read("clean-room-rebuild")
      assert.match(text, /research\/rebuilds\/<target>-build\//)
      assert.doesNotMatch(text, /except `build\/`/)
    })

    // Review findings 1-3 (fowler-culinary-site PR #16).
    it("keeps the study folder out of the repo and its path out of the build side", async () => {
      const text = await read("clean-room-rebuild")
      assert.doesNotMatch(text, /research\/rebuilds\/<target>\/`/, "the study folder must not be a repo path named after the target")
      assert.doesNotMatch(text, /Read\(research\/rebuilds\/<target>\/\*\*\)/, "a deny rule must not name the study path")
      assert.doesNotMatch(text, /Deny it the target's domain and the study folder|sandbox path rule/, "no instruction may deny the study folder by path")
      assert.match(text, /outside the shared repo and outside the build sandbox/)
      assert.match(text, /opaque `<study-id>`/)
      assert.doesNotMatch(text, /STUDY_ROOT|\$HOME\/clean-room/, "the shared skill must not name a default study location")
    })

    it("lets the build side check the spec hash from its own folder", async () => {
      const text = await read("clean-room-rebuild")
      assert.match(text, /git hash-object <build-folder>\/spec\.md\)" = "\$\(cat <build-folder>\/spec\.sha\)/)
      assert.match(text, /Only the firewall reviewer writes `spec\.md` and `spec\.sha`/)
      assert.match(text, /Build lane locks `ledger\.md`[^\n]*but not `spec\.md` or `spec\.sha`/)
      assert.match(text, /A mismatch stops the build side/)
      assert.match(text, /that record is never the firewall reviewer's confirmation/)
      assert.match(text, /the firewall reviewer claims exactly `<build-folder>\/spec\.md` and `<build-folder>\/spec\.sha`/)
      assert.match(text, /fixed only by a new firewall issue, never by editing `spec\.sha`/)
      assert.match(text, /git merge-base --is-ancestor "\$issue" "origin\/<base>"/, "the pair's last commit must have reached the base through a merged issue PR")
      assert.match(text, /git diff --quiet HEAD -- <build-folder>\/spec\.md <build-folder>\/spec\.sha/, "no uncommitted spec edits")
      assert.match(text, /git diff --quiet "origin\/<base>" -- <build-folder>\/spec\.md <build-folder>\/spec\.sha/, "a superseded issue is still an ancestor of the base, so compare with the base's current pair")
      assert.match(text, /match the base branch's current pair, so a superseded issue fails/)
      assert.doesNotMatch(text, /%an/, "a Git author is not an identity check")
      assert.match(text, /it writes `spec\.sha` only after comparing the copy with the hash in `provenance\.md`/)
      assert.match(text, /firewall reviewer compares the build folder's `spec\.sha`/)
      assert.match(await read("clean-room-rebuild", "references/obligation-ledger.md"), /`spec\.sha` in this folder/)
      assert.doesNotMatch(await read("clean-room-rebuild", "references/obligation-ledger.md"), /recorded in provenance\.md/)
    })

    it("never sends matched target text back to the build side", async () => {
      const text = await read("clean-room-rebuild")
      assert.doesNotMatch(text, /list of matching strings from \*our\* code goes back to the build side/)
      assert.match(text, /nothing about it goes to the build side: not the text, not file paths or line numbers, not the patch/)
      assert.match(text, /Inside the build lane's existing locks, the firewall reviewer rewrites each match/)
      assert.match(text, /no build session may read the branch's history or diffs/)
      assert.match(text, /squash-merge the branch after the rewrite/)
      assert.match(text, /From the scan on, no build session may read/)
      assert.match(text, /must not fetch `refs\/pull\/<n>\/head`/)
      assert.match(text, /After the squash merge, close `provenance\.md`/)
      assert.match(text, /Never record the pre-squash branch head anywhere/)
      assert.match(text, /update any test or fixture that asserts a rewritten string, then run the full suites on the rewritten tree/)
      assert.match(text, /repeat the scan, the rewrite and the full suites over the whole tree/)
      assert.match(text, /the rewrite happens in the build lane itself, before that lane goes to review/, "a lane keeps its locks until its PR merges")
      assert.match(text, /reassigns the build lane's owner to the firewall reviewer/)
      assert.match(text, /--owner <firewall reviewer> --reviewer <other peer>/, "owner and reviewer must stay distinct")
      assert.match(text, /Each issue or re-issue is its own short issue lane/, "a PR-flow lane keeps its locks until merge")
      assert.match(text, /takes that lane through review until its locks are released/)
      assert.match(text, /--owner <new builder> --reviewer <other peer>/, "a new build session must own the lane to edit it")
      assert.match(text, /never anything about the target, the study folder's path, or the captures/)
      assert.match(text, /the study lane locks and commits one status file that no other lane uses, `clean-room\/<study-id>\.md`/, "claims need --files and handoffs need a diff")
      assert.doesNotMatch(text, /study lane has no repo files to lock/)
      assert.doesNotMatch(text, /separate rewrite lane/)
    })

    // Grok review of fowler-culinary-site lane f: the skill assumed PR flow.
    it("works with PR flow on and off", async () => {
      const text = await read("clean-room-rebuild")
      assert.match(text, /`\[pr_flow\]\.enabled = true` and does not set `\[features\]\.pr_flow = false`/, "btrain needs both for PR flow")
      assert.match(text, /With PR flow off, peer `btrain handoff resolve` is final and releases the lane's locks/)
      assert.doesNotMatch(text, /A lane keeps its locks until its PR merges, so the rewrite/, "the in-lane rewrite must not rest on a PR-only rule")
      assert.match(text, /Do not open the next issue lane until the issue commit is on the base branch/)
      assert.match(text, /`git merge --squash`/, "a repo without PRs still squashes the rewritten branch")
      assert.match(text, /With PR flow off, it holds them until its peer resolves it/)
      assert.doesNotMatch(text, /reached the base through a merged issue PR/, "the check comment must fit both modes")
      // Grok lane c round 1.
      assert.match(text, /`git merge --squash` into the base branch, then one commit and a push of the base branch/, "a squash leaves nothing until it is committed")
      assert.match(text, /merges the issue commit into the base branch and pushes it right away/, "the build check reads origin/<base>")
      assert.match(text, /No lane other than an issue lane ever claims either file/)
      assert.match(text, /btrain lets only the current owner change the owner/, "spec 005 FR-5 reassignment is owner-only")
      assert.match(text, /The firewall reviewer, as the lane's owner, reassigns the build lane to that new builder/)
      // Grok PR review of codeslp/btrain#245.
      assert.match(text, /every lane in this skill commits on its own branch, never on the base branch/, "unreviewed or unsquashed commits must not reach the base")
      assert.match(text, /squash, push and delete the unsquashed branch right away, before any other lane claims those files/)
      assert.match(text, /before the lane goes to review or to a new builder, update any test or fixture that asserts a rewritten string/)
      assert.match(text, /That other peer reviews the lane only after a scan with no new matches and a passing suite run/)
      assert.doesNotMatch(text, /in our own words\. That other peer reviews the lane\./, "review comes after tests are rewritten")
      // Grok lane c round 3: a merge commit or rebase merge publishes the matched lines.
      assert.match(text, /The build lane is the exception in both modes: it is published only by squash/)
      assert.match(text, /squash-merge the branch after the rewrite, never with a merge commit or a rebase merge/)
    })

    it("does not count unknown evidence as a pass", async () => {
      assert.match(await read("clean-room-rebuild"), /Unknown, skipped, truncated, or contradictory evidence never counts as a pass/)
    })
  })
})
