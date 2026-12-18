# Check a linked btrain installation

Use one clean main checkout for the installed CLI. Run `npm link --offline --ignore-scripts` there and develop in separate worktrees. A link follows local edits immediately. It does not fetch or merge upstream changes.

A probe in the checkout can change along with the files it checks. Schedule a trusted copy outside it. For a manual check, run the probe from the trusted installation checkout with the same PATH used by the operator.

```sh
export BTRAIN_EXPECTED_ORIGIN=https://github.com/codeslp/btrain.git
node scripts/runtime-drift.mjs "$PWD" "$HOME/.btrain/repos.json"
```

Pin the expected URL independently in the scheduler. The probe compares both the configured and rewritten fetch URLs before contacting origin. A mismatch reports `origin-url` and skips the lookup. Without the pin, verify the origin first. An unpinned check trusts the local origin configuration and can report a match against the wrong remote. Use a trusted checkout. The probe does not protect against concurrent config changes or a compromised local Git installation.

The probe reads the upstream main commit with `git ls-remote`. It checks the branch, tracked and untracked runtime changes visible to Git (including the bundled agentchattr code), all declared package executables, registered repository availability and project-local npm overrides. Counts refer to registry entries, including repeated paths and malformed entries. Overrides count affected registrations once. Git-ignored files stay outside the runtime check. Disabled registrations still get a filesystem check. An empty registry checks only the installation and any configured listener. Malformed entries report `invalid-registration` without hiding other results. Missing or relative PATH entries report `relative-path`. A detached external drive reports `repository-unavailable` until remounted. The affected checkout cannot be verified while the drive is absent. The probe never runs a consumer's code. It cannot inspect aliases, unrelated shell environments, remote machines generated template contents, lockfile changes or installed dependency versions.

The probe uses system Git and ps from `/usr/bin:/bin`. Git ignores inherited configuration and global URL rewrites. The public codeslp/btrain HTTPS origin needs no credential helper. A private origin that needs those settings may report `upstream-unverified`.

Exit 0 means the checks matched. Exit 1 reports differences or incomplete verification. Exit 2 means the probe failed. Treat a missing or stale scheduled report as unknown. For upstream failures, inspect `upstreamError` for an exit status or error code and a redacted reason. An unreachable upstream needs a fresh check once connectivity returns.

## Optional long-running listener

Omit the third argument when listening is disabled. To monitor a running listener, pass a private receipt file as the third argument. Create it only after verifying a fresh launch from the clean checkout, the actual process command, the matching lease PID and advancing listener measurements. The JSON fields are:

- `pid` is the numeric listener process ID.
- `started` is the trimmed output of `LC_ALL=C ps -p "$pid" -o lstart=`.
- `tree` is the output of `git rev-parse HEAD:src/brain_train` at launch.

A process exit, different start time or new runtime tree reports `listener-restart`. Verify the new process and replace the receipt after a deliberate restart. Never refresh it from the current checkout alone. Removing the receipt argument disables this check. No Slack credentials or Slack API calls are needed.

## Scheduling

Run a trusted copy outside the checkout at login and periodically with a user scheduler. Set an explicit PATH and use absolute paths. Save the JSON atomically in a private directory and alert locally on a nonzero exit or a malformed result. Keep the last check time visible. Check the scheduled job after a login or a Node upgrade. Reinstall the trusted probe after its code changes.

Investigate differences before changing files. Use a clean fast-forward of main after review. Restore the link if needed. Review local overrides with their owners. Restart only affected services, respecting any pause or stop request. Run the probe again. Detection never updates Git, restarts a service or enables Slack.
