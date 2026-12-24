// Spec 030: which programs a shell command starts. This only names them for the
// owner's page and for the role test. It decides no permission.

// A longer command is read only in part, so that no text can hold up a pass.
const MAX_TEXT = 20_000
const KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "time", "noglob", "!", "{"])

function leadingKeywords(words) {
  const first = words.findIndex((word) => !KEYWORDS.has(word))
  return first < 0 ? words.length : first
}

/**
 * The words of each program in `command`. Quotes keep their text together,
 * comments are left out, and a here-document is input, not a command.
 */
export function stagesOf(command) {
  const text = String(command).slice(0, MAX_TEXT)
  const stages = [[]]
  const heredocs = []
  let word = null
  const endWord = () => { if (word !== null) stages.at(-1).push(word); word = null }
  const endStage = () => { endWord(); if (stages.at(-1).length) stages.push([]) }
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (char === "\\") { i += 1; if (text[i] !== "\n") word = (word ?? "") + (text[i] ?? ""); continue }
    if (char === "'" || char === '"') {
      word ??= ""
      for (i += 1; i < text.length && text[i] !== char; i += 1) {
        if (char === '"' && text[i] === "\\") i += 1
        word += text[i] ?? ""
      }
      continue
    }
    if (text.startsWith("<<<", i)) { endWord(); i += 2; continue }
    if (text.startsWith("$((", i)) { const end = text.indexOf("))", i); i = end < 0 ? text.length : end + 1; word = `${word ?? ""}0`; continue }
    const heredoc = /^<<-?\s*(['"]?)([\w.-]+)\1/.exec(text.slice(i, i + 80))
    if (heredoc) { endWord(); heredocs.push(heredoc[2]); i += heredoc[0].length - 1; continue }
    if (char === "#" && word === null) { while (i + 1 < text.length && text[i + 1] !== "\n") i += 1; continue }
    if (char === "\n") {
      endStage()
      while (heredocs.length) {
        const end = heredocs.shift()
        let line
        do {
          const stop = text.indexOf("\n", i + 1)
          line = text.slice(i + 1, stop < 0 ? undefined : stop).trim()
          i = stop < 0 ? text.length : stop
        } while (line !== end && i < text.length)
      }
      continue
    }
    // `2>&1` and `&>file` are redirections, not the end of a program.
    if (char === "&" && (text[i - 1] === ">" || text[i + 1] === ">")) { word = (word ?? "") + char; continue }
    if (/[;&|()`]/.test(char)) { endStage(); continue }
    if (/\s/.test(char)) { endWord(); continue }
    word = (word ?? "") + char
  }
  endStage()
  return stages.map((words) => words.slice(leadingKeywords(words))).filter((words) => words.length)
}

export const isAssignment = (word) => /^\w+=/.test(word)
const RUNS_ITS_ARGUMENTS = new Set([".", "source", "eval", "exec", "command", "builtin", "cd", ...KEYWORDS, "for", "case", "function"])

/** The programs to replace with stand-ins, or null when a real one could run anyway. */
export function programsOf(command) {
  if (/[`]|\$\(|(^|\s)PATH=/.test(command) || command.length > MAX_TEXT) return null
  // A keyword is not a program, so no stand-in can take its place.
  if (/(^|[;&|(\n])\s*(time|noglob|if|while|until|for|case|\{|!)\s/.test(command)) return null
  const stages = stagesOf(command)
  const programs = stages.map((words) => words.find((word) => !isAssignment(word)) ?? "")
  // Git is real here, so it may not reach another folder.
  if (stages.some((words, index) => programs[index] === "git" && words.some((word) => /^[/~]|\.\.|=\//.test(word)))) return null
  // A program with a relative path does not exist in an empty project.
  const contained = (name) => (name.includes("/") ? !name.startsWith("/") && !name.startsWith("~") && !name.split("/").includes("..") && !name.includes("$") : /^[\w.@+-]+$/.test(name) && !RUNS_ITS_ARGUMENTS.has(name))
  return programs.length && programs.every(contained) ? programs.filter((name) => !name.includes("/")) : null
}
