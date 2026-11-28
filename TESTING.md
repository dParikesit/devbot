# Devbot verification

All tests used synthetic credentials, local fixtures and fake GitHub/OpenChamber sessions. No GitHub writes, App changes, deployment or live LAN session were performed.

## Commands and results

```bash
npm run typecheck
npm test
npm run build
npm run check:extension
DEVBOT_DOMAIN=devbot.example.org docker compose -f deploy/compose.yaml config --quiet
sh -n deploy/devbot-validate-node
git diff --check
```

- **26 tests passed:** the 19 prior flows plus seven control-plane tests. The prior suite still checks signed webhook/roles, GitHub App permissions, pinned `staging`, a real local Git worktree and independent validator, same-session clarification/revision, interrupted dispatch, ambiguous SDK/GitHub writes, safe retry and issue closure.
- **Seven control-plane tests** (`test/control.test.ts`): TOML inline/file token and case parsing (including the sample), malformed/duplicate/unsafe config and redaction, all three worker endpoints with invalid credentials and two valid instances, replay after reassignment/removal, paused publication without starving an unaffected instance, outbound refresh/outage and local session binding, and legacy/scoped state handling.
- **Isolation evidence:** each valid instance could fetch only its repo and obtain its own job while both were running. With the other instance's valid credentials and current snapshot, `dispatch`, `bound`, `question`, `blocked`, and `ready` for the first instance's real job ID returned `stale`. The rightful instance's dispatch, bind and publish were accepted. Stale snapshot revisions gave `409` without queue/claim changes.
- **Session evidence:** the previous SQLite flow still uses one session across restart, clarification and PR revision. The new HTTP-scoped worker flow records one synthetic SDK start and one send to the **same session ID** after gateway outage; presenting a different session ID is refused before SDK access. A route restored from TOML resumes the original ID and pinned base rather than starting a replacement.
- **Extension:** `check:extension` rebuilds the actual panel/service/manifest and passes the OpenChamber SDK **2.8.1** checker plus **27 smoke assertions**. These exercise the bundled service over authenticated loopback, a disposable TLS gateway, invalid/partial credentials, redacted status, redirect refusal, mode `0600`, restart persistence and the bundled panel's SDK bridge against a fake authenticated parent. The panel is a classic script; repeated SDK `ready` notifications don't repeat initialization or writes.
- **Build/syntax:** Node 24 typecheck and both bundles pass. Compose config validation checks the declarative config without starting containers. The validator wrapper passes shell syntax checking.

## Remaining live checks

The release's API/iframe contract was checked against installed OpenChamber web and SDK 2.8.1 code; the smoke test does not install into a running OpenChamber UI. On the intended authenticated LAN host and a disposable repo, verify actual panel install/approval and pause/resume, mode/permissions with the deployed UID, selected agent and OpenCode managed policy on both start and send, matching GitHub origin and read-only SSH key, and worktree visibility. Verify the real validator sandbox/image and provider, Caddy TLS, App authorization/rulesets, webhook delivery/retry, GitHub GraphQL publishing and issue close on the selected base, and a revision using the same original session. The gateway is a trusted routing administrator; same-UID access and operator provisioning are documented in the README.
