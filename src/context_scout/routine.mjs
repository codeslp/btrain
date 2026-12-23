// Decide from the request alone whether a task is one narrow edit that needs no
// search. A wrong skip can hide something important and a wrong search only
// costs time, so any doubt means a search. No word may signal risk, and the
// last word of every phrase must name something this file knows. "Polish the docs
// search" ends in an unknown thing, so it is a search.

const any = (...parts) => new RegExp(`\\b(?:${parts.join("|")})\\b`)

// More than one spot, more than one step, a condition or an open question.
const wider = any("and", "then", "also", "plus", "while", "so", "if", "when", "whenever", "unless", "until", "because", "why", "whether", "maybe", "somehow",
  "all", "every", "each", "any", "everywhere", "across", "throughout", "both", "other", "via", "used by", "called by", "consumers?", "callers?", "modules?", "packages?", "files", "repo", "codebase", "project")
// Wording with legal, security or money consequences.
const sensitive = any("legal", "terms", "liability", "licen[cs]e", "copyright", "privacy", "policy", "policies", "compliance", "gdpr", "disclaimers?", "consent", "security", "auth",
  "authentication", "authorization", "oauth", "permissions?", "roles?", "passwords?", "secrets?", "credentials?", "tokens?", "billing", "payments?", "pric(?:e|es|ing)", "fees?",
  "refunds?", "discounts?", "tax(?:es)?", "subscriptions?", "renewals?", "auto-renewal", "trial", "warranty")
// Names and strings that something else can depend on, even inside prose.
const contract = any("public", "exported", "keys?", "flags?", "constants?", "enums?", "columns?", "endpoints?", "routes?", "fields?", "env(?:ironment)? var(?:iable)?s?", "identifiers?", "slugs?",
  "(?:error|status|exit|reason) codes?", "log (?:lines?|messages?|prefix|format|output|statements?)", "links?(?! (?:text|label))", "urls?", "anchors?", "commands?", "snippets?", "code (?:block|example|sample)s?",
  "directives?", "pragmas?", "annotations?", "decorators?", "shebang", "front ?matter", "eslint", "noqa", "ts-ignore", "type hints?", "doctests?", "openapi", "swagger", "aria", "aria-label", "selectors?", "class ?names?",
  "translations?", "locales?", "i18n", "snapshots?", "golden")
// Fine as the subject of a document, but not of an edit to code, data or UI.
const topic = any("api", "sdk", "cli", "env", "environment", "config", "configuration", "database", "db", "sql", "schema", "migrations?", "json", "payload", "requests?", "responses?", "logs?", "logging", "logger",
  "metrics?", "errors?", "exceptions?", "deploy(?:ment)?", "ci", "workflows?", "production", "string literals?", "templates?", "library")

// A test can depend on these, so changing one is not fixed sample data.
const outcome = any("expected", "expects?", "expectations?", "assert(?:ion|ions|s)?", "thresholds?", "limits?", "timeouts?", "pass", "passes", "passing", "fails?", "failing", "totals?", "counts?", "amounts?", "rates?",
  "coverage", "ids?", "status")

const legalPath = /licen[cs]e|terms|privacy|security|legal|policy|notice/
const prosePath = /\.(?:md|mdx|markdown|txt|rst|adoc)$|(?:^|\/)readme$/
const dataPath = /fixture|mock|seed|sample|dummy|testdata|test[-_]data|__mocks__|(?:^|[/._-])(?:test|spec)s?(?:[/._-]|$)/
// Whitespace can carry meaning in these, so only braces-and-semicolon files pass.
const freeform = /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less|json|go|rs|java|kt|c|h|cc|cpp|hpp|cs|swift|php|dart|scala|html)$/
const layoutSafe = /\.(?:py|rb|sh)$/

const list = text => new Set(text.split(" "))
// Words that join phrases. Everything between two of them is one phrase.
const before = list("in on of for from above below before after near inside within under at into onto over beside between around")
const joins = list(`the a an this that our my its some one single to with as by -> => → is are was be been should needs ought says say said reads read spelled called named instead rather than not just only properly correctly please it has have
  make made , : off`)
const verbs = list(`fix correct repair remove drop delete clean tidy adjust add insert append change update replace swap switch set edit rename call use make have reword rephrase rewrite polish proofread capitalize capitalise tighten shorten
  simplify improve soften strip trim collapse squash squeeze convert reindent re-indent indent run apply format reformat re-format wrap rewrap re-wrap reflow break give put lowercase uppercase`)
const rewords = list("reword rephrase rewrite polish proofread capitalize capitalise tighten shorten simplify improve soften")
const formatter = "(?:prettier|gofmt|rustfmt|clang-format|black|ruff format|ktlint|swiftformat)"
const formatted = new RegExp(`^(?:(?:run |apply )?${formatter} (?:on |to |over )?|(?:re-?)?format )(?:the )?<(?:prose|code|layout)>(?: (?:with|using) ${formatter})?$`)

// What the last word of a phrase can name.
const heads = {
  defect: list("typo typos misspelling misspellings spelling grammar punctuation capitalization capitalisation casing wording agreement mistake mistakes misspelled misspelt"),
  prose: list("readme docstring docblock jsdoc javadoc comment faq changelog guide tutorial runbook contributing paragraph sentence intro introduction prose markdown"),
  documents: list("doc docs documentation comments docstrings wiki handbook overview notes"),
  caption: list("label tooltip heading title caption subtitle subheading placeholder"),
  widget: list("button link tab icon"),
  area: list("page screen modal dialog form card panel navbar nav bar sidebar footer header menu box section dashboard view banner toolbar drawer popup popover window table wizard step input section field"),
  code: list("function method class loop file body call functions block helper imports import line lines code component routine brace bracket parenthesis tag"),
  spot: list("end start beginning top bottom middle row tests"),
  value: list("name username email address date birthday city country phone number description string company product person author bio nickname surname pet"),
  data: list("fixture fixtures mock stub data record sample seed"),
  space: list("whitespace newline newlines spaces space indentation indenting formatting tabs"),
}
const kinds = new Map(Object.entries(heads).flatMap(([kind, names]) => [...names].map(name => [name, kind])))
const flaws = list("missing double doubled duplicate duplicated repeated extra stray misspelled misspelt mistyped")
const flawed = list("word period stop comma apostrophe article letter hyphen quote parenthesis <text>")
const locals = list("local loop private file-private class-private unexported function-local")
const bindings = list("var variable const index counter iterator accumulator flag helper method function func fn list array")
const madeUp = list("mock mocked dummy fake sample stub made-up")
const texts = list("text copy label wording")

function kindOf(words) {
  const last = words.at(-1), rest = words.slice(0, -1)
  if (rest.includes("<path>")) return undefined
  if (words.length === 1 && (last === "<text>" || last === "<name>")) return "literal"
  if (/^<(?:prose|code|layout|data|path)>$/.test(last)) return "path"
  if (flawed.has(last) && rest.some(word => flaws.has(word))) return "defect"
  if (last === "local" || last === "function-local") return "local"
  if (bindings.has(last) && rest.some(word => locals.has(word))) return "local"
  if (/^lines?$/.test(last) && rest.some(word => word === "blank" || word === "empty")) return "space"
  if (/^(?:lines?|text|paragraph|comment)$/.test(last) && rest.includes("long")) return "long"
  if (texts.has(last) && rest.some(word => /^(?:button|tooltip|heading|title|placeholder|help|helper|link|menu|tab|empty-state)$/.test(word))) return "caption"
  if (/^(?:section|page|heading|title|table|document)$/.test(last) && rest.some(word => /^(?:prose|documents)$/.test(kinds.get(word)))) return "prose"
  if (last === "text") return "value"
  if (last === "item" && rest.at(-1) === "menu") return "widget"
  if (/^(?:order|user|product)$/.test(last) && rest.some(word => madeUp.has(word))) return "data"
  if (/^\d+$|^(?:first|second|third|last|two|three)$/.test(last)) return "count"
  return kinds.get(last)
}

// Split a request into phrases. Return nothing if one names an unknown thing.
function phrases(text) {
  const found = [], actions = []
  let words = [], after = "start", starts = true
  const close = () => {
    // A quoted text or name after a known thing belongs to it: the label "Go".
    const quoted = words.length > 1 && /^<(?:text|name)>$/.test(words.at(-1)) && kindOf(words.slice(0, -1)) ? words.pop() : null
    if (words.length) found.push({ kind: kindOf(words), words, after, quoted })
    words = []
  }
  for (const word of text.replace(/([,:])/g, " $1 ").split(/\s+/).filter(Boolean)) {
    const edge = before.has(word) ? "place" : joins.has(word) ? "join" : null
    if (starts && verbs.has(word)) {
      close()
      actions.push(word)
      after = "verb"
    } else if (edge) {
      close()
      // An article keeps the link to the word before it.
      if (!/^(?:the|a|an|this|that|our|my|its|some|one|single)$/.test(word)) after = edge
    } else words.push(word)
    starts = /^(?:[,:]|<(?:prose|code|layout|data)>)$/.test(word)
  }
  close()
  return found.every(({ kind }) => kind) ? { found, actions } : null
}

// Openings and closings that do not change the task.
const opening = new RegExp("^(?:" + [
  "(?:\\[[\\w -]+\\]|[A-Za-z]+-\\d+)[: -]*", "[A-Z]{2,}: ", "(?:nit|tiny fix|minor|chore|docs|style|quick one|small one)(?:: ?| )",
  "(?:hey|hi|hello|sorry to bother you|when you get a chance|if you have a moment),? ", "(?:please|pls|plz|just) ",
  "(?:can|could|would|will) you (?:please |kindly |just )?(?!mind)", "(?:could|can|may) i ask you to ", "would it be (?:ok|okay|possible) to ",
  "(?:as an? [\\w ]{1,20},? )?(?:i|we)(?: would|'d)? (?:need|want|like) (?:you )?(?:to )?", "let's ",
].join("|") + ")", "i")
const gerund = /^would you mind (fix|correct|reword|rephras|renam|chang|updat|replac|remov|adjust|capitaliz|swapp|add)ing /i
const verbOf = { rephras: "rephrase", renam: "rename", chang: "change", updat: "update", replac: "replace", remov: "remove", capitaliz: "capitalize", swapp: "swap" }
const subject = "(?:formatting|whitespace|spacing|text|copy|wording|style|docs|local|class-internal|test data)"
const closing = new RegExp("(?:" + [
  "[,;.?]? (?:thanks|thank you|thx|please|pls)", `(?:[,;:.]| -+| —)? ?\\(?(?:${subject}(?: changes?)? only|only ${subject})\\)?`,
  "(?:[,;.]| -+| —)? ?\\(?(?:no (?:logic|code|behaviou?r|functional|other|wording|content) changes?|nothing else(?: (?:imports|uses|calls) it)?)\\)?",
  "[,;.]? (?:without (?:changing|touching) (?:any |the )?(?:words|wording|logic|code|text|content|behaviou?r|meaning)|keeping the (?:same )?meaning)",
  "[,;.] ?it(?:'s| is) only used (?:here|there|in (?:that|this) file)", "[,;.] (?:please )?(?:just )?(?:fix|correct) (?:it|this|that|the spelling)(?: in the fixture)?", "[,;.] fix",
  " (?:at|to) \\d+ (?:columns|cols|characters|chars)", " (?:down |in)?to (?:(?:a )?single(?: ones?| lines?)?|(?:just )?one)", " to (?:sentence|title|lower|upper) ?case", " so (?:that )?it (?:reads|flows|sounds) [\\w ]+", "[?.! ]+",
].join("|") + ")$", "i")

function plain(task) {
  let text = task.trim().replace(/\s+/g, " ").replace(/’/g, "'"), previous
  do {
    previous = text
    text = text.replace(opening, "").replace(gerund, (_, stem) => (verbOf[stem.toLowerCase()] ?? stem) + " ").replace(closing, "")
  } while (text !== previous)
  return text.replace(/^([\w -]{1,30}?) (?:cleanup|naming|fix|tweak):/i, "$1:")
}

function pathKind(path) {
  if (dataPath.test(path)) return "<data>"
  if (prosePath.test(path)) return "<prose>"
  if (freeform.test(path)) return "<code>"
  return layoutSafe.test(path) ? "<layout>" : "<path>"
}

// Hide exact text, paths, dates and code names, so their words are not read as
// the task.
function mask(text) {
  const quotes = [], paths = []
  const masked = text
    .replace(/"([^"]*)"|“([^”]*)”|`([^`]*)`|(?<!\w)'([^']*)'(?!\w)/g, (_, ...parts) => {
      quotes.push(parts.slice(0, 4).find(part => part !== undefined))
      return "<text>"
    })
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]*\w|\b\d{4}-\d\d-\d\d\b|\b\d{3}-\d{4}\b/g, "<text>")
    .replace(/(?<![\w<])(?:[\w@.-]+\/)+[\w@.-]*\w|(?<![\w<])[\w-]+(?:\.[\w-]+)*\.[a-z]\w{0,9}\b(?!\()/gi, path => {
      paths.push(path.toLowerCase())
      return pathKind(path.toLowerCase())
    })
    .replace(/(?<![\w<])[#$_]?(?:[a-zA-Z]+(?:_\w+)+|[a-z]+[A-Z]\w*|_\w+|#\w+|[A-Z][a-z]+[A-Z]\w*)(?:\(\))?|\b[a-z]\w*\(\)/g, "<name>")
    .toLowerCase()
  return { masked, quotes, paths }
}

const joined = /\b(spelling|grammar|punctuation|typos?|wording|capitali[sz]ation)(?:, and| and| or|,|\/| &) (?=spelling|grammar|punctuation|typos?|wording|capitali[sz]ation)/g
const becomes = /<(?:text|name)> (?:to|with|as|by|->|=>|→|for|instead of|not|rather than|(?:is |are )?(?:should|needs to|ought to) (?:just )?(?:be|say|read)(?: spelled| called| named)?) <(?:text|name)>/
const renamed = /<(?:text|name)>.* (?:to|as|->|=>|→) <(?:text|name)>/
const states = /\b(?:to|with|as|say|read|be|called|spelled|make it|->|=>|→|<\w+>) ?<text>|^(?:make|set) .*<text>$/

function editsProse({ text, has, object, actions }) {
  if (!has("prose") && !has("documents") && !/<prose>/.test(text)) return false
  if (has("defect") || becomes.test(text)) return true
  // Rewording needs one passage. All the docs are too wide.
  return actions.some(action => rewords.has(action)) && (object?.kind === "prose" || (object?.kind === "literal" && has("prose")))
}

function editsLayout({ text, has, found, actions, paths }) {
  if (paths.length !== 1) return paths.length === 0 && has("space") && has("prose") && /\b(?:trailing|extra|stray) (?:whitespace|spaces)\b/.test(text)
  if (found.some(({ kind }) => !["space", "long", "path", "spot", "code", "prose", "count"].includes(kind))) return false
  const file = /<(prose|code|layout|data|path)>/.exec(text)[1]
  if (file === "path" || file === "data") return false
  if (/\b(?:indentation|indenting|tabs|spacing)\b|^re-?indent\b/.test(text)) return file === "code"
  if (has("space")) return file === "code" || /\b(?:trailing|blank|empty|extra|stray|newlines?)\b/.test(text)
  return has("long") && (file === "prose" || has("prose") || /\bcomment\b/.test(text)) && /^(?:re-?)?(?:wrap|flow)/.test(actions[0] ?? "")
}

function renamesLocal({ has, found, actions, text }) {
  const onlyNames = found.every(({ kind }) => ["local", "literal", "code", "path"].includes(kind))
  const newName = becomes.test(text) || renamed.test(text) || /\b(?:called|named|call it) <name>/.test(text)
  const asked = actions.some(action => /^(?:rename|change|update|use|call)$/.test(action)) || /\bshould\b|->/.test(text)
  return has("local") && onlyNames && newName && asked
}

function editsData({ text, has, found, words }) {
  if (!has("data") && !/<data>/.test(text)) return false
  if (outcome.test(text) || found.some(({ kind }) => ["code", "caption", "widget", "space", "local"].includes(kind))) return false
  const sample = has("value") || becomes.test(text) || words.some(word => madeUp.has(word))
  return sample && (states.test(text) || becomes.test(text) || /^use (?:a|an) /.test(text))
}

function editsCaption({ text, has, object, found, actions }) {
  const button = found.find(({ kind }) => kind === "widget")
  // A button alone is a component. Its text must be the subject.
  const buttonText = button && (button.quoted || button.words.includes("<text>") || /\b(?:say|says|read|reads)\b/.test(text) || (actions.includes("rename") && object === button))
  if ((!has("caption") && !buttonText) || found.some(({ kind }) => ["data", "local", "space", "value"].includes(kind))) return false
  if (has("defect") || states.test(text)) return true
  return object?.kind === "caption" && actions.some(action => rewords.has(action))
}

// "Local label" and "private docs" are not names in code.
const isLocal = new RegExp("\\b(?:local|private|file-private|unexported)\\b(?! (?:label|button|heading|tooltip|title|caption|docs?|readme|comment|text)\\b)"
  + "|\\bfunction-local\\b|\\bloop (?:var|variable|counter|index|iterator)\\b")
const arrow = "(to|as|->|=>|→)", plainName = "[a-z_$][\\w$]*"
const afterBinding = new RegExp(`\\b(var|variable|const|counter|index|iterator|accumulator|helper|method|function|func|fn) (?!(?:to|as|in|inside|within|from|of|for|called|named|should|needs|ought|is)\\b)${plainName}`)
const bothNames = new RegExp(`(?<![\\w<])[\\w$]+ ${arrow} (?:<name>|${plainName})(?=$| (?:in|inside|within)\\b)`)
const newName = new RegExp(`(<name>|<text>) ${arrow} ${plainName}`)
const oldName = new RegExp(`(?<![\\w<>])[\\w$]+ ${arrow} <name>`)
const givenName = new RegExp(`\\b(called|named|call it|instead of) ${plainName}`)

// The short names in a local rename are not part of the request.
function hideNames(text) {
  return text.replace(afterBinding, "$1 <name>").replace(bothNames, "<name> $1 <name>").replace(newName, "$1 $2 <name>")
    .replace(oldName, "<name> $1 <name>").replace(givenName, "$1 <name>")
}

export function routine(task) {
  // A longer request is not one narrow edit.
  if (task.length > 240) return false
  const { masked, quotes, paths } = mask(plain(task))
  let text = masked.replace(joined, "").replace(/\bnext to\b/g, "near").replace(/[;,] (?:(?:it|but|which|and it) )?(?=(?:should|needs to|ought to) )/, " ")
  if (/^(?:fix|correct) (?:a |the )?(?:spelling )?(?:typo|spelling)(?: mistake| error)?$/.test(text)) return true
  if (/\b(?:used|called) by\b/.test(text)) return false
  const local = isLocal.test(text)
  if (local) text = hideNames(text)
  if ([wider, sensitive, contract].some(words => words.test(text)) || paths.some(path => legalPath.test(path))) return false
  if (!local && quotes.some(quote => sensitive.test(quote.toLowerCase()) || /_|^--|^\/|^[A-Z][A-Z\d]{4,}$/.test(quote))) return false
  if (/(?:says?|reads?)$/.test(text)) return false
  if (formatted.test(text)) return true
  const parsed = phrases(text)
  if (!parsed) return false
  const { found, actions } = parsed
  // Parts of the program are places here. As the thing to edit, they need a search.
  if (actions.length > 1 || found.some(({ kind, after }) => (kind === "code" || kind === "area" || kind === "spot") && after === "verb")) return false
  const request = { text, found, actions, paths, words: text.split(" "), object: found.find(({ after }) => after === "verb"), has: kind => found.some(phrase => phrase.kind === kind) }
  if (local) return renamesLocal(request)
  if (editsLayout(request) || editsProse(request)) return true
  if (topic.test(text)) return false
  return editsData(request) || (editsCaption(request) && !quotes.some(quote => /[$€£%]/.test(quote)))
}
