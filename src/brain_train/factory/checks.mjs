// Spec 030 FR-001, FR-003-FR-006: how an agent may run the project's checks.
//
// A permission rule reads `*` as "anything" and compares the text of a command,
// so a check with a pattern or a space cannot be written as an exact rule. Such
// a check gets a number. `factory-check 2` runs the second check of the charter
// and takes nothing else.

import fs from "node:fs/promises"
import path from "node:path"
import { isAssignment, stagesOf } from "./shell.mjs"

const PROGRAM = "factory-check"
const PLAIN = /^[A-Za-z0-9_./:=@+-]+$/

export const quote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`
const isNumbered = (form) => form.startsWith(`${PROGRAM} `)

/** What an agent types for each check. */
export const checkForms = (checks) => checks.map((words, index) => (words.every((word) => PLAIN.test(word)) ? words.join(" ") : `${PROGRAM} ${index + 1}`))

/** Exact rules: a longer or changed form does not match. */
export const exactRules = (checks) => checkForms(checks).map((form) => `Bash(${form})`)

/** A builder may add options to a plain check, but never to a numbered one. */
export const builderRules = (checks) => checkForms(checks).map((form) => `Bash(${form}${isNumbered(form) ? "" : ":*"})`)

/** Write the program for the numbered checks into `bin`. */
export async function writeCheckProgram(bin, tree, checks) {
  const cases = checkForms(checks).flatMap((form, index) => (isNumbered(form) ? [`  ${index + 1}) exec ${checks[index].map(quote).join(" ")} ;;`] : []))
  if (!cases.length) return
  await fs.mkdir(bin, { recursive: true })
  await fs.writeFile(path.join(bin, PROGRAM), `#!/bin/bash
if [ $# -ne 1 ]; then echo "Give only the number of the check." >&2; exit 2; fi
cd ${quote(tree)} || exit 1
export CI=true
case "$1" in
${cases.join("\n")}
esac
echo "There is no such check." >&2
exit 2
`, { mode: 0o755 })
}

/** Write the program with which a builder takes back a file that it made and does not need. Nothing is deleted. */
export async function writeDropProgram(bin, tree, kept) {
  await fs.mkdir(bin, { recursive: true })
  await fs.mkdir(kept, { recursive: true })
  await fs.writeFile(path.join(bin, "factory-drop"), `#!/bin/bash
cd ${quote(tree)} || exit 1
for file in "$@"; do
  if [ ! -f "$file" ] || [ -L "$file" ] || [ -z "$(git ls-files --others -- ":(literal)$file" 2>/dev/null)" ]; then
    echo "$file is not a new file of this project, so it stays." >&2; exit 1
  fi
  mv -n -- "$file" ${quote(kept)}/"$(date +%s)-$RANDOM-$(basename -- "$file")" || exit 1
done
`, { mode: 0o755 })
}

// btrain's standard reviewer rules allow more than a factory review may: longer
// forms of two test commands (FR-003), and ways to write a file (FR-004).
const TOO_WIDE = ["Bash(npm test *)", "Bash(node --test *)", "Bash(rtk npm test *)", "Bash(rtk node --test *)", "Bash(rtk sed *)", "Bash(rtk rg *)"]
const NEVER = ["Bash(git *--output*)", "Bash(rtk git *--output*)"]
const ALLOW = "--allowedTools="
const extraArgs = (checks) => [...(checks.length ? [`${ALLOW}${exactRules(checks).join(",")}`] : []), `--disallowedTools=${NEVER.join(",")}`]

/** The options of a factory reviewer, from those of an ordinary one. */
export const reviewerArgs = (args, checks) => [...extraArgs(checks), ...args.map((arg) => (arg.startsWith(ALLOW) ? TOO_WIDE.reduce((text, rule) => text.replaceAll(`,${rule}`, ""), arg) : arg))]

/** The same change in a bash wrapper. It leaves the options in `args`. */
export const reviewerArgsInBash = (checks) => `args=(${extraArgs(checks).map(quote).join(" ")})
for arg in "$@"; do
  if [[ $arg == ${ALLOW}* ]]; then
${TOO_WIDE.map((rule) => `    arg=\${arg//${quote(`,${rule}`)}/}`).join("\n")}
  fi
  args+=("$arg")
done`

// Options that take the next word as their value.
const TAKES_VALUE = new Set(["--directory", "--project", "--python", "--with", "--package", "-p", "-C", "-c", "--import", "--require", "-r"])
const HAS_SUBCOMMAND = new Set(["ruff", "npm", "pnpm", "yarn", "bun", "cargo", "go", "make", "just", "poetry", "git"])
const nameOf = (word = "") => path.posix.basename(word).replace(/\.[cm]?js$/, "").replace(/^(python)[\d.]+$/, "$1")
const isPlainWord = (word) => /^[a-z][\w:-]*$/.test(word ?? "")

/** The tool that a program's words run, such as "pytest", in whatever way it is started. */
function toolOf(words) {
  let rest = [...words]
  const skipOptions = () => { while (rest[0]?.startsWith("-") && rest[0] !== "-m") rest = rest.slice(TAKES_VALUE.has(rest[0]) ? 2 : 1) }
  for (let turns = 0; turns < 8 && rest.length; turns += 1) {
    const name = nameOf(rest[0])
    if (isAssignment(rest[0]) || ["timeout", "time", "env", "rtk"].includes(name)) { rest = rest.slice(1); while (rest[0]?.startsWith("-")) rest = rest.slice(["-k", "-s", "-u"].includes(rest[0]) ? 2 : 1); if (/^\d+[smh]?$/.test(rest[0] ?? "")) rest = rest.slice(1) }
    else if (name === "uv" && rest[1] === "run") { rest = rest.slice(2); skipOptions() }
    else if (["npx", "bunx", "uvx"].includes(name)) { rest = rest.slice(1); skipOptions() }
    else if (["python", "bash", "sh", "zsh"].includes(name)) {
      if (rest[1] === "-m") rest = rest.slice(2)
      // The text of a program that is given with -c has no name.
      else return rest[1]?.startsWith("-") ? "" : path.posix.basename(rest[1] ?? "")
    } else if (name === "node") {
      if (rest.includes("--test")) return "node --test"
      if (["-e", "-p", "--eval", "--print"].includes(rest[1])) return ""
      rest = rest.slice(1); skipOptions()
      return nameOf(rest[0])
    } else if (name === "btrain") {
      const inner = rest.slice(rest.indexOf("--") + 1).join(" ")
      // `btrain review check` runs these two and refuses all others.
      if (rest[1] === "review" && rest[2] === "check") return rest.includes("--") ? /^(npm test|node --test)(?= |$)/.exec(inner)?.[1] ?? "" : ""
      return ["btrain", ...rest.slice(1, 3).filter(isPlainWord)].join(" ")
    } else {
      rest = rest.slice(1)
      if (!HAS_SUBCOMMAND.has(name)) return name
      if (name === "git") skipOptions()
      return [name, ...rest.slice(0, rest[0] === "run" ? 2 : 1).filter(isPlainWord)].join(" ")
    }
  }
  return ""
}

const GIT_READS = ["status", "log", "diff", "show"].map((name) => ["git", name])
const VERDICTS = ["resolve", "request-changes"].map((name) => ["btrain", "handoff", name])

/** What a role cannot do its job without (FR-001), as `{ need, tool, words, check }`. */
export function namedNeeds(role, { checks = [], commands = [] }) {
  const others = role === "builder" ? [...commands.map((command) => stagesOf(command)[0] ?? []), ["git", "add"], ["git", "commit"]] : [...GIT_READS, ...VERDICTS]
  const needs = [...checks, ...others].map((words, index) => ({ words, tool: toolOf(words), check: index < checks.length ? index + 1 : 0 })).filter(({ tool }) => tool)
  // A command that runs the tool of a check is another way to meet that need.
  const own = needs.filter(({ check, tool }, index) => check || needs.findIndex((entry) => entry.tool === tool) === index)
  // Two checks can use one tool. Then only their full text tells them apart.
  return own.map((entry) => ({ ...entry, need: own.filter(({ tool }) => tool === entry.tool).length > 1 ? entry.words.join(" ") : entry.tool }))
}

/** Which of these needs a shell command tries to meet. */
export function needsIn(command, needs, depth = 0) {
  const found = stagesOf(command).flatMap((words) => {
    // `bash -lc "text"` runs the text.
    const inner = ["bash", "sh", "zsh"].includes(nameOf(words[0])) && /^-\w*c$/.test(words[1] ?? "") ? words[2] : ""
    if (inner && depth < 3) return needsIn(inner, needs, depth + 1)
    if (words[0] === PROGRAM) return needs.find(({ check }) => check === Number(words[1]))?.need
    const tool = toolOf(words)
    const shared = (entry) => entry.words.filter((word) => words.includes(word)).length / new Set([...entry.words, ...words]).size
    return needs.filter((entry) => entry.tool === tool).sort((a, b) => shared(b) - shared(a))[0]?.need
  })
  return [...new Set(found.filter(Boolean))]
}
