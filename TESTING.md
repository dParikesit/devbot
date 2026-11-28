# Devbot verification

All tests used synthetic credentials, local fixtures and fake GitHub/OpenChamber sessions. No GitHub writes, App changes, deployment or live LAN session were performed.

## Commands and results

```bash
npm run typecheck
npm test
npm run build
npm run check:extension
sh -n deploy/devbot-validate-node
sh -n deploy/devbot-validate-node-host
git diff --check
```

- **40 tests passed (including subtests):** the suite checks signed webhooks and actor roles, per-repo GitHub App tokens, a real local Git worktree and independent validation, same-session clarification/revision, interrupted dispatch, ambiguous SDK/GitHub writes, safe retry and issue closure.
- **Runtime and control plane:** explicit `devbot-builder` preserves the v1 snapshot and route digests. The suite covers malformed selectors, primary-capable named agent IDs, the omitted agent, route changes, refusal to poll on an unapproved selection even when the gateway keeps the old repo route, and durable session ownership across a restart. The actual SDK wire is parsed with its published schema; mocked host refusals and a creation-only acknowledgment cannot result in fallback, replay, validation, or publish.
- **Instance ownership:** each valid instance could fetch only its repo and obtain its own job while both were running. With the other instance's valid credentials and current snapshot, `dispatch`, `bound`, `question`, `blocked`, and `ready` for the first instance's real job ID returned `stale`. The rightful instance's dispatch, bind and publish were accepted. Stale snapshot revisions gave `409` without queue/claim changes.
- **Base refresh:** the first `staging` offer upgrades intake A to proven fast-forward B with `rootSha`, `expected` and `running` saved together. Concurrent polls share a compare. After a SQLite restart with a newer tip C, the offer still uses B. The actual Git fixture fetches C to the private ref but roots the worktree and first published change at B, leaves the dirty primary checkout unchanged, and refuses a missing or rewritten remote even with a stale private ref. A revision keeps the original root and expected PR head without another base refresh. Deleted, non-fast-forward and failed GitHub reads/comparisons block only the affected job.
- **Extension:** `check:extension` rebuilds the actual panel/service/manifest and passes the OpenChamber SDK **2.8.1** checker plus **51 smoke assertions**. These use authenticated loopback and a disposable TLS gateway. They check legacy settings are readable but require confirmation before polling, exact local acceptance and restart persistence at mode `0600`, active-journal protection, panel re-confirmation after a gateway-side change, refusal of replayed form submission as confirmation, redirect refusal and token redaction.
- **Validator:** both wrapper examples pass `sh -n`; the host sample runs only a synthetic test fixture and fails when its named suite is missing or failing. The Git fixture exercises the existing publish-after-validation gate with no live code or credentials.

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

The automated tests do not install in a live UI. On the intended authenticated LAN host and a disposable repo, follow the [README smoke test](README.md#8-github--smoke-test-a-label-reply-and-revision), checking local runtime confirmation, actual model and agent on start and continuation, provider, clone/deploy-key access and worktree visibility. Verify the installed validator, App authorization and rulesets, signed webhook delivery/redelivery, the first-offer base refresh, GraphQL publishing and issue close, and a revision using the same session. Verify SQLite persistence across a gateway restart.
