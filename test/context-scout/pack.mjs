// Install the packed package offline in the fixture's own prefix.
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../", import.meta.url))

export function install(f) {
  const npm = (...args) => execFileSync("npm", [...args, "--ignore-scripts", "--offline", "--no-audit", "--no-fund"], {
    cwd: f.base, env: { ...f.env, npm_config_update_notifier: "false" }, encoding: "utf8", timeout: 30000,
  })
  const [{ filename }] = JSON.parse(npm("pack", root, "--json"))
  npm("install", "--prefix", f.base, join(f.base, filename))
  const modules = join(f.base, "node_modules")
  return { bin: name => join(modules, ".bin", name), package: join(modules, "btrain") }
}
