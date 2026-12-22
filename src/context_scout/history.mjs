import { git } from "./git.mjs"
import { words } from "./search.mjs"

// Infer only a one-for-one declaration rename, with an otherwise identical signature.
function previousName(patch, needle) {
  const lines = patch.split("\n").filter(line => /^[+-](?![+-])/.test(line))
  if (lines.length !== 2 || !lines[0].startsWith("-") || !lines[1].startsWith("+")) return
  const declaration = /^[+-]\s*(?:(?:export|async|default)\s+)*(?:function|def|class|const)\s+([\w$]+)/
  const before = lines[0].match(declaration)?.[1]
  if (!before || lines[1].match(declaration)?.[1] !== needle || before === needle) return
  if (lines[0].slice(1).replace(before, needle) === lines[1].slice(1)) return before
}

// Subjects are search input only. Do not expose arbitrary commit text or author data.
export async function historyLeads(root, files, query, sources, limit, gaps, stop, scoped, blobs) {
  const commits = new Map()
  function add(sha, basis, score) {
    if (!/^[0-9a-f]{40,64}$/.test(sha) || /^0+$/.test(sha)) return
    const lead = commits.get(sha) ?? { sha, basis: [], score: 0 }
    if (!lead.basis.includes(basis)) lead.basis.push(basis)
    lead.score += score
    commits.set(sha, lead)
  }
  async function read(args) {
    if (stop()) throw new Error()
    return (await git(root, args, limit)).trimEnd()
  }
  if (!files.length) {
    gaps.add("No eligible history paths")
    return []
  }
  try {
    if (await read(["rev-parse", "--is-shallow-repository"]) === "true") gaps.add("Shallow history")
    const log = ["log", "--no-ext-diff", "--no-textconv", "--no-show-signature"]
    const paths = []
    let size = 0
    for (const file of files) {
      size += Buffer.byteLength(file) + 1
      if (size > 96000) {
        gaps.add("History path limit")
        break
      }
      paths.push(file)
    }
    const rows = (await read([...log, "-513", "--format=%H%x09%s", "HEAD", "--", ...paths])).split("\n")
    if (rows.length > 512) gaps.add("History commit limit")
    for (const row of rows.slice(0, 512)) {
      const [sha, subject] = row.split("\t")
      if (!subject) continue
      const tokens = new Set(words(subject.slice(0, 1024)))
      const score = query.terms.filter(t => tokens.has(t)).length
      if (score) add(sha, "subject", score)
    }
    const target = sources.find(x => x.kind === "source")
    if (target) {
      const oid = (await read(["ls-tree", "HEAD", "--", target.path])).split(/\s/)[2]
      if (!oid || oid !== blobs.get(target.path)) {
        gaps.add("History target changed or unavailable")
      } else {
        const line = String(target.line)
        const blame = (await read(["blame", "--no-textconv", "--porcelain", "-L", line + "," + line, "HEAD", "--", target.path]))
        add(blame.split(" ")[0], "blame", 1)
      }
      const needle = target.symbol || (query.token && query.literal)
      if (needle) {
        const changes = (await read([...log, "-6", "--format=%H", ...(scoped ? [] : ["--follow"]),
          "-S" + needle, "HEAD", "--", target.path])).split("\n")
        if (changes.length > 5) gaps.add("History change limit")
        for (const sha of changes.slice(0, 5)) add(sha, "change", 1)
        if (!scoped && oid === blobs.get(target.path) && target.basis === "definition" && changes[0]) {
          const patch = (await read([...log, "-1", "-U0", "--format=", "--follow", "-S" + needle, "HEAD", "--", target.path]))
          const prior = previousName(patch, needle)
          if (prior) {
            const earlier = (await read([...log, "-6", "--format=%H", "--follow", "-S" + prior,
              "HEAD", "--", target.path])).split("\n").filter(sha => sha && sha !== changes[0])
            if (earlier.length) add(earlier[0], "rename", 1)
            else gaps.add("Earlier symbol history unavailable")
          }
        }
      }
    }
  } catch {
    gaps.add("History unavailable or incomplete")
  }
  return [...commits.values()].sort((a, b) => b.score - a.score).slice(0, 5)
}
