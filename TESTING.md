# Devbot verification

All tests used synthetic credentials, local fixtures and fake GitHub/OpenChamber sessions. No GitHub writes, App changes, deployment or live LAN session were performed.

## Commands and results

```bash
npm run typecheck
node --experimental-transform-types --disable-warning=ExperimentalWarning --test test/projects.test.ts
npm test
npm run build
npm run check:extension
git diff --check
```

- **60 tests passed (including subtests):** signed webhooks and actor roles, per-repo GitHub App tokens, native REST issue status, linked Project status, verified merge closure, actionable failure comments, a real local Git worktree, same-session clarification/revision, and interrupted/ambiguous work.
- **Runtime and control plane:** the v2 worker snapshot removes `validator` and rejects the old wire shape. An explicit `devbot-builder` still produces the identical v1 route fingerprint. A populated v1 database migrates without losing tasks, inbox, outbox, or deliveries, and its local session binding survives. The suite covers malformed selectors, primary-capable named agent IDs, omission, route changes, refusal to poll on an unapproved selection, and durable session ownership across restart. Mocked SDK refusals and a creation-only acknowledgment cannot result in fallback, replay, diff capture, or publication.
- **Instance ownership:** each valid instance could fetch only its repo and obtain its own job while both were running. With the other instance's valid credentials and current snapshot, `dispatch`, `bound`, `question`, `blocked`, and `ready` for the first instance's real job ID returned `stale`. The rightful instance's dispatch, bind and publish were accepted. Stale snapshot revisions gave `409` without queue/claim changes.
- **Base refresh:** the first `staging` offer upgrades intake A to proven fast-forward B with `rootSha`, `expected` and `running` saved together. Concurrent polls share a compare. After a SQLite restart with a newer tip C, the offer still uses B. The actual Git fixture fetches C to the private ref but roots the worktree and first published change at B, leaves the dirty primary checkout unchanged, and refuses a missing or rewritten remote even with a stale private ref. A revision keeps the original root and expected PR head without another base refresh. Deleted, non-fast-forward and failed GitHub reads/comparisons block only the affected job.
- **Issue lifecycle:** fake transport asserts the exact native status values, response category, `2026-03-10` API version and existing App scope. Tests cover preview-disabled responses, closed issues, queue/bind/PR boundaries, clarification and revision, status coalescing, retry/restart, and close/status serialization. Signed merge tests for `main` and `staging` cover unmerged closures, unrelated PRs, invalid signature/installation/repo/head/bases/body/author, stale routes, and replay. An ambiguous PR creation followed by a fast merge with branch deletion is reconciled; failed issue closure retries after restart.
- **Projects:** all five focused mocked-transport tests passed. They verify all four option mappings, pagination, per-board field and option IDs, no mutations for empty or already-correct items, partial reads, malformed boards, denied writes, narrow installation credentials and a gateway-only personal credential. Lifecycle tests also verify separate retries, closure without replay, status supersession, and the v2-to-v3 SQLite migration.
- **Failure comments:** fixed messages for agent checks, permission blockers, legacy and malformed outcomes; transient vs exhausted GitHub publication; authorized intake failure retained across restart and a comment outage; no raw details or false “passed” status. No failed or unsafe turn publishes.
- **Extension:** `check:extension` rebuilds the actual panel/service/manifest and passes the OpenChamber SDK **2.8.1** checker plus **51 smoke assertions**. These use authenticated loopback and a disposable TLS gateway. They check legacy settings are readable but require confirmation before polling, exact local acceptance and restart persistence at mode `0600`, active-journal protection, panel re-confirmation after a gateway-side change, refusal of replayed form submission as confirmation, redirect refusal and token redaction.
- **No external validator:** the real Git fixture captures exact allowed changes and publishes through a fake GitHub transport without a validator executable. No-change and unsafe diff cases still stop. Tests verify the same prompt tells the coding agent to run relevant checks before `ready` on start, answer, and revision.

## Released OpenChamber 2.8.1 contract

- The [published service schema](https://github.com/openchamber/openchamber/blob/v2.8.1/packages/sdk/src/service-host-schemas.ts#L39-L53) accepts optional `model` and `agent` for start but only session ID and prompt for send. The [server callback](https://github.com/openchamber/openchamber/blob/v2.8.1/packages/web/server/lib/guests/service-host-api.ts#L110-L147) returns only ID and directory for start, dropping `promptDispatched`, `model` and `agent` from the internal result. It also does not return the internal dispatch state for send.
- In the [released session implementation](https://github.com/openchamber/openchamber/blob/v2.8.1/packages/web/server/lib/openchamber-sessions/routes.ts#L764-L899), OpenChamber checks a supplied agent ID and primary mode when its catalog is available, checks a supplied model against the available catalog, and otherwise passes explicit choices to OpenCode. It fills omissions from its existing defaults, or from saved selections on send when readable. Omitted models can resolve to [Auto routing](https://github.com/openchamber/openchamber/blob/v2.8.1/packages/web/server/lib/openchamber-sessions/routes.ts#L918-L937), which can also replace the agent; Devbot requires a concrete model and does not call Auto. The guest API has no way to preflight the catalog, attest effective selection/configuration or require existing saved selections on send. No Devbot fallback or retry substitutes a selector.

## Gateway-only Compose

Validation used a temporary checkout layout containing only `deploy/compose.yaml`, the tracked TOML sample copied to `deploy/gateway.toml`, and dummy text files at the two secret paths. The environment file was `/dev/null`; no live `.env`, TOML or secrets were read. No containers were started.

```sh
docker compose --env-file /dev/null -f deploy/compose.yaml config --quiet
docker compose --env-file /dev/null -f deploy/compose.yaml config --services
docker compose --env-file /dev/null -f deploy/compose.yaml config --volumes
docker compose --env-file /dev/null -f deploy/compose.yaml config --format json
```

Compose v5.8.0 reported only the `gateway` service and `gateway-data` volume. The rendered model contains only the `127.0.0.1:8080:8080/tcp` host mapping, not a public bind. The data volume still mounts at `/state` for SQLite, the TOML bind is read-only, and `app_private_key` and `webhook_secret` remain file-backed mounts. Applying the [README's containerized proxy override](README.md#containerized-reverse-proxy) in the fixture also passed `config --quiet`: the merged model joins `devbot-proxy` and publishes **no** gateway port.

## Remaining live checks

On the VPS, verify DNS and trusted TLS for `devbot.homelab.dparikesit.com` at the existing proxy, that port 8080 is not publicly reachable, and that the proxy forwards the exact webhook bytes and worker authentication headers. Check `https://devbot.homelab.dparikesit.com/healthz`, then use **Verify and save** from the LAN to test authenticated connectivity. Health alone does not validate credentials, routing for the POST endpoints, or GitHub App access.

The automated tests do not install in a live UI. On a disposable repo and the intended LAN host, follow the [README smoke test](README.md#8-github--smoke-test-a-label-reply-and-revision). Verify the installed App can set the [public-preview Issue Status](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issue-statuses) using its existing Issues grant. With GitHub's built-in status sync disabled, verify each intended Project moves an existing issue item from **Ready** through **In progress**, **In review** and **Done** using its [configured credential](README.md#project-access); repeat with an issue on no board. Verify that a real signed `pull_request.closed` merge closes the tracked issue (including on `staging`) while an unmerged close does not. Also verify the updated LAN extension, real model/agent check behavior, Git/GitHub access, real failure comments, and SQLite persistence across a gateway restart. A matching status PATCH is not atomic with outside issue closes: GitHub documents conditional reads but not a conditional issue PATCH.
