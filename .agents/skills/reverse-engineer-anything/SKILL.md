---
name: reverse-engineer-anything
description: "Study how a shipped binary, package, Electron or JavaScript bundle, APK, firmware image, or page you own behaves, using REA's evidence-first method (observation, inference, unknown) to explain a feature, compare versions, or decompile code. Only for software you are authorized to analyze. Not for rebuilding, reimplementing, cloning, or replicating what you studied, and not when the request includes building our own version: use clean-room-rebuild for those, which runs a legal gate first. Skip for ordinary source-repository architecture analysis."
metadata:
  version: "40"
  upstream: morluto/rea c9aecde580d26d4e7745c2623a4efa327a27367e
---

# Reverse engineer anything (study only)

This skill is for study of software you are authorized to analyze: your own
builds, software whose license or terms permit analysis, or a target where a
human has confirmed the authorization in writing. It explains what an artifact
does and ties every claim to evidence. It does not build anything.

**Not for rebuilds.** If the request asks to rebuild, reimplement, clone,
replicate, or "make our own version of" what you are studying, stop and use
`clean-room-rebuild` instead, even if the request also asks to reverse engineer.
That skill runs a legal gate before any observation and keeps study and build in
separate sessions. REA is used only on its study side, and nothing you read
here (decompiled code, bundled JavaScript, extracted strings) may cross into a
build session.

Before you start, confirm the user is authorized to analyze the target. If the
target's terms of service or license forbid reverse engineering, or the study
would require bypassing auth, rate limits, bot detection, DRM, or a license
check, stop and say so.

## Method

Follow the pinned upstream text in [references/upstream-SKILL.md](references/upstream-SKILL.md),
with the btrain overrides below. Where an override and the upstream text
disagree, the override wins.

### Opening the guides

The upstream text is vendored verbatim, and its links were written for a
`SKILL.md` at the skill root. Read from `references/upstream-SKILL.md`, a
link such as `references/native-and-artifacts.md` resolves to
`references/references/...`, which does not exist. Open every guide from this
skill's root instead. The guides sit next to the upstream text:

- [references/native-and-artifacts.md](references/native-and-artifacts.md)
- [references/javascript-applications.md](references/javascript-applications.md)
- [references/android-applications.md](references/android-applications.md)
- [references/runtime-observation.md](references/runtime-observation.md)
- [references/evidence-workflows.md](references/evidence-workflows.md)
- [references/connection-and-recovery.md](references/connection-and-recovery.md)

### btrain overrides

- **Do not build.** Where the upstream text says to build with normal coding
  tools when the user asks to build something, hand the request to
  `clean-room-rebuild` instead.
- **Use the pinned package.** Where the upstream text says
  `npx -y rea-agents@latest`, use `npx -y rea-agents@6.4.0`, the version that
  `VENDORED.md` pins. `@latest` runs whatever npm serves at that moment.
- **Do not run setup.** An agent never runs `rea setup` with `--yes`, never
  applies a setup plan, and never follows the setup or repair steps in
  `references/connection-and-recovery.md`. If REA tools are missing or
  registration is stale, stop and report the blocker. The operator registers
  REA by following `VENDORED.md`, which passes `--skill=false` so that setup
  does not install a second, ungated copy of this skill.

The REA MCP tools the upstream text names (`open_binary`,
`analyze_javascript_application`, `inspect_web_network_capture`, and others)
are not installed by btrain. Without them, the evidence rules still apply.
