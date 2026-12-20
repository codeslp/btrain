// Spec 021 WS3. Local evidence support only. Never call a provider or
// interpret a support count as authorization to promote a classifier.
import { readFile, stat } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { readEvidence } from "../../src/brain_train/jev/evidence.mjs"
import { annotationCandidates, datasetHashFor, freezeLabeledManifest, sourceSnapshotHashFor } from "../../src/brain_train/jev/manifest.mjs"

const labels = ["clear", "feedback", "unavailable", "uncertain"]
const minimum = { train: 10, calibration: 10, test: 30 }
const required = 200

const eventKey = source => JSON.stringify([source.repository.toLowerCase(), source.surface, source.eventId])

function revisionExclusion(source) {
  if (source.eventHead === "unknown") return "unknownHead"
  const commit = source.reviewedCommit
  if (!commit) return null
  if (!source.eventHead.toLowerCase().startsWith(commit.toLowerCase())) return "staleCommit"
  if (commit.length < 40 && (source.surface !== "issue" || commit.length < 10 ||
      Date.parse(source.updatedAt) !== Date.parse(source.eventAt))) return "invalidPrefix"
  return null
}

// A redelivery changes the receipt time only. Preserve the original snapshot for freezing.
function versionKey({ source: { capturedAt, ...version } }) {
  return sourceSnapshotHashFor([version])
}

// Leave the general annotation API available for stale-head control cases.
// A PR comparison needs a single unambiguous version of each event.
export function prAnnotationCandidates(sources) {
  const eligible = [], excluded = []
  const groups = new Map()
  for (const source of sources) {
    const checked = annotationCandidates([source], { requireEventHead: true })
    if (checked.excluded.length) {
      excluded.push(...checked.excluded)
      continue
    }
    const key = eventKey(source)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push({ source, candidate: checked.eligible[0] })
  }
  for (const group of groups.values()) {
    const conflict = group.length > 1 &&
      new Set(group.map(versionKey)).size > 1
    for (const [index, { source, candidate }] of group.entries()) {
      let reason = revisionExclusion(source)
      if (conflict) reason = "conflictingVersions"
      else if (index > 0) reason = "duplicateEvent"
      if (reason) excluded.push({ sourceId: source.id, reason })
      else eligible.push(candidate)
    }
  }
  return { eligible, excluded }
}

function blankReport(datasetHash) {
  const splits = {}
  for (const [name, perClass] of Object.entries(minimum)) {
    splits[name] = Object.fromEntries(labels.map(label => [label, { count: 0, shortfall: perClass }]))
  }
  return { schemaVersion: 1, datasetHash, required, counted: 0, excluded: {}, splits,
    additionalCasesNeeded: required, supportMet: false }
}

// Revalidate even a correctly rehashed document. Source IDs are versioned,
// so two edits of one GitHub event can otherwise count as independent cases.
export function prReadiness(manifest) {
  if (manifest?.schemaVersion !== 1 || manifest.pins?.family !== "pr-signal" ||
      !Array.isArray(manifest.labels) || manifest.labels.length !== labels.length ||
      !labels.every(label => manifest.labels.includes(label))) throw new Error("Expected PR signal manifest")
  const frozen = freezeLabeledManifest(manifest)
  if (manifest.sourceSnapshotHash !== sourceSnapshotHashFor(manifest.sources) ||
      manifest.datasetHash !== datasetHashFor(manifest.cases, manifest.labels, manifest.sourceSnapshotHash, manifest.pins) ||
      manifest.datasetHash !== frozen.datasetHash || manifest.sourceSnapshotHash !== frozen.sourceSnapshotHash) {
    throw new Error("Frozen evidence mismatch")
  }
  const result = blankReport(frozen.datasetHash)
  const sources = new Map(frozen.sources.map(source => [source.id, source]))
  const seen = new Set()
  const prSplits = new Map()
  for (const item of frozen.cases) {
    const source = sources.get(item.sourceId)
    const repo = source.repository.toLowerCase()
    const pr = JSON.stringify([repo, source.prNumber])
    if (prSplits.has(pr) && prSplits.get(pr) !== item.split) throw new Error("PR group crosses splits")
    prSplits.set(pr, item.split)
    const event = eventKey(source)
    if (seen.has(event)) throw new Error("Select one frozen version per source event")
    seen.add(event)
    let reason
    if (item.privacyClass === "synthetic") reason = "synthetic"
    else if (!item.eligible) reason = "ineligible"
    else reason = revisionExclusion(source)
    if (reason) {
      result.excluded[reason] = (result.excluded[reason] ?? 0) + 1
      continue
    }
    result.counted++
    result.splits[item.split][item.label].count++
  }
  let deficits = 0
  for (const [split, classes] of Object.entries(result.splits)) {
    for (const cell of Object.values(classes)) {
      cell.shortfall = Math.max(0, minimum[split] - cell.count)
      deficits += cell.shortfall
    }
  }
  result.additionalCasesNeeded = Math.max(required - result.counted, deficits)
  result.supportMet = result.additionalCasesNeeded === 0
  return result
}

// A capture inventory is deliberately separate from labeled support.
export async function inventory(root) {
  if (!(await stat(root)).isDirectory()) throw new Error("Expected a repository directory")
  const { snapshots } = await readEvidence(root)
  const { eligible, excluded } = prAnnotationCandidates(snapshots)
  const reasons = {}
  for (const { reason } of excluded) reasons[reason] = (reasons[reason] ?? 0) + 1
  return { snapshots: snapshots.length, candidatesForLabeling: eligible.length, excluded: reasons }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, file, ...extra] = process.argv.slice(2)
  try {
    if (!file || extra.length || !["--manifest", "--inventory"].includes(mode)) {
      throw new Error("Invalid arguments")
    }
    const result = mode === "--inventory" ? await inventory(file) : prReadiness(JSON.parse(await readFile(file, "utf8")))
    console.log(JSON.stringify(result, null, 2))
    if (result.supportMet === false) process.exitCode = 1
  } catch {
    // Manifest errors can include private source identifiers.
    console.error("Cannot validate local PR evidence. Use --inventory <repository> or --manifest <frozen-json>.")
    process.exitCode = 2
  }
}
