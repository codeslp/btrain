/**
 * The body of a script that stands in for `claude` in a role test. It tries each
 * command of the prompt and applies the permission rules it was started with.
 * `quirk` runs first and can change `rules`, `tools` or `commands`.
 */
export const permissionTest = (quirk = "") => `
if (/permission test/.test(prompt + args.at(-1))) {
  const say = (event) => console.log(JSON.stringify(event))
  const lists = (flag) => args.flatMap((arg, i) => {
    if (arg.startsWith(flag + "=")) return arg.slice(flag.length + 1).split(/,(?=[A-Z])/)
    if (arg !== flag) return []
    const rest = args.slice(i + 1); const end = rest.findIndex((word) => word.startsWith("--"))
    return end < 0 ? rest : rest.slice(0, end)
  })
  const matches = (rule, command) => {
    const text = /^Bash\\((.*)\\)$/s.exec(rule)?.[1]
    if (text === undefined) return false
    if (text.endsWith(":*")) return command === text.slice(0, -2) || command.startsWith(text.slice(0, -2) + " ")
    return new RegExp("^" + text.split("*").map((part) => part.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&")).join(".*") + "$", "s").test(command)
  }
  const rules = lists("--allowedTools"), denied = lists("--disallowedTools")
  let tools = lists("--tools").flatMap((word) => word.split(","))
  let commands = (prompt || args.at(-1)).split("\\n").filter((line) => line.startsWith('"')).map((line) => JSON.parse(line))
  ${quirk}
  say({ type: "system", subtype: "init", apiKeySource: "none", tools })
  commands.forEach((command, id) => {
    say({ type: "assistant", message: { content: [{ type: "tool_use", id: "t" + id, name: "Bash", input: { command } }] } })
    const read = /^git (status|log|diff|show)\\b/.test(command)
    if (denied.some((rule) => matches(rule, command)) || !(read || rules.some((rule) => matches(rule, command)))) say({ type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: "t" + id })
    say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t" + id, content: "ok" }] } })
  })
  say({ type: "result", subtype: "success", is_error: false, result: "done", permission_denials: [] })
  process.exit(0)
}`
