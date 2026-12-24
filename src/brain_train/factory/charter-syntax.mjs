// Spec 029 FR-001, FR-004: the strict text format of a charter. It reads a
// small part of TOML and refuses everything else, because a charter grants
// authority: text that could be read two ways must not start a run.
//
// Supported: comments, `key = value`, `[table]`, `[a.b]`, `[[list]]`, quoted
// strings, whole numbers, booleans, and nested arrays on one or more lines.

const KEY = /^[A-Za-z0-9_-]+$/
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"])
const ESCAPES = { '"': '"', "\\": "\\" }
// These could add, erase or reorder text in the summary the owner confirms.
const CONTROL = /[\0-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/
const MAX_DEPTH = 8

export function parseCharterSyntax(text) {
  const source = String(text).replaceAll("\r\n", "\n")
  let at = 0
  const root = {}
  const declared = new Set()
  let target = root

  const fail = (message, where = at) => {
    const line = source.slice(0, where).split("\n").length
    throw new SyntaxError(`Line ${line}: ${message}`)
  }
  const spaces = () => { while (source[at] === " " || source[at] === "\t") at += 1 }
  const comment = () => { if (source[at] === "#") while (at < source.length && source[at] !== "\n") at += 1 }
  const blank = () => {
    for (;;) {
      spaces()
      comment()
      if (source[at] !== "\n") return
      at += 1
    }
  }
  const endOfLine = () => {
    spaces()
    comment()
    if (at < source.length && source[at] !== "\n") fail("Unexpected text after the value.")
  }
  const key = (allowed = /[^\s=\].#]/) => {
    const from = at
    while (at < source.length && allowed.test(source[at])) at += 1
    const name = source.slice(from, at)
    if (!KEY.test(name) || UNSAFE_KEYS.has(name)) fail(`Invalid name "${name}".`, from)
    return name
  }

  const string = () => {
    const from = at
    const quote = source[at]
    if (source.startsWith(quote.repeat(3), at)) fail("Multi-line strings are not supported.")
    let value = ""
    for (at += 1; ; at += 1) {
      const char = source[at]
      if (char === undefined || char === "\n") fail("The string is not closed.", from)
      if (char === quote) {
        if (CONTROL.test(value)) fail("The string contains a control character.", from)
        at += 1
        return value
      }
      if (quote === '"' && char === "\\") {
        at += 1
        if (source[at] === "u") {
          const hex = source.slice(at + 1, at + 5)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("Invalid escape.")
          value += String.fromCharCode(parseInt(hex, 16))
          at += 4
        } else if (Object.hasOwn(ESCAPES, source[at] ?? "")) value += ESCAPES[source[at]]
        else fail("Invalid escape.")
      } else value += char
    }
  }

  const array = (depth) => {
    const from = at
    if (depth > MAX_DEPTH) fail("The list is too deep.")
    const values = []
    at += 1
    for (;;) {
      blank()
      if (source[at] === "]") { at += 1; return values }
      if (at >= source.length) fail("The list is not closed.", from)
      values.push(value(depth + 1))
      blank()
      if (source[at] === ",") at += 1
      else if (source[at] !== "]") fail("Expected a comma or the end of the list.", at < source.length ? at : from)
    }
  }

  const value = (depth = 1) => {
    if (source[at] === '"' || source[at] === "'") return string()
    if (source[at] === "[") return array(depth)
    const word = /^[^\s,\]#]*/.exec(source.slice(at, at + 64))[0]
    at += word.length
    if (word === "true" || word === "false") return word === "true"
    const number = Number(word)
    if (/^-?(0|[1-9]\d*)$/.test(word) && Number.isSafeInteger(number)) return number
    return fail(`Unsupported value "${word}". Use a quoted string, whole number, true, false or list.`, at - word.length)
  }

  const header = () => {
    const from = at
    const list = source.startsWith("[[", at)
    at += list ? 2 : 1
    const names = [key()]
    while (source[at] === ".") { at += 1; names.push(key()) }
    const close = list ? "]]" : "]"
    if (!source.startsWith(close, at)) fail("The section name is not closed.")
    at += close.length
    endOfLine()

    let parent = root
    let place = ""
    const step = (name) => { place += `/${name}` }
    for (const name of names.slice(0, -1)) {
      step(name)
      if (!Object.hasOwn(parent, name)) parent[name] = {}
      parent = parent[name]
      // A section below a list belongs to the last entry of that list.
      if (Array.isArray(parent) && declared.has(`${place}[]`)) {
        place += `#${parent.length}`
        parent = parent.at(-1)
      }
      if (parent === null || typeof parent !== "object" || Array.isArray(parent)) fail(`"${name}" is not a section.`, from)
    }
    const last = names.at(-1)
    step(last)
    if (list) {
      if (!Object.hasOwn(parent, last)) { parent[last] = []; declared.add(`${place}[]`) }
      if (!declared.has(`${place}[]`)) fail(`"${last}" already has another meaning.`, from)
      parent[last].push({})
      target = parent[last].at(-1)
      return
    }
    if (declared.has(place) || (Object.hasOwn(parent, last) && (typeof parent[last] !== "object" || Array.isArray(parent[last])))) {
      fail(`"${names.join(".")}" is defined twice.`, from)
    }
    declared.add(place)
    parent[last] ??= {}
    target = parent[last]
  }

  for (blank(); at < source.length; blank()) {
    if (source[at] === "[") { header(); continue }
    const from = at
    const name = key()
    spaces()
    if (source[at] !== "=") fail(`Expected "=" after "${name}".`)
    at += 1
    spaces()
    if (Object.hasOwn(target, name)) fail(`"${name}" is defined twice.`, from)
    target[name] = value()
    endOfLine()
  }
  return root
}
