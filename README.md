# Devbot

Devbot turns an authorized GitHub issue into one persistent OpenChamber session and one reviewable PR. It uses a GitHub App gateway on a public VPS and a background extension on an existing private OpenChamber server. The worker dials the gateway over HTTPS; the VPS never calls the LAN and neither OpenChamber nor OpenCode needs a public API.

## Behavior

1. A repo **maintainer or admin** applies the configured label to an open issue. The gateway verifies the GitHub signature, installation and repo IDs, label and current actor permissions, then queues the issue durably. An optional `actors` list further restricts all actions.
2. The LAN worker opens a named Devbot session in a dedicated `devbot/issue-<number>` git worktree. The issue URL appears in its prompt. The gateway posts queued, started, clarification, validation, blocked and publication messages on the issue; it does not relay tool logs or a transcript.
3. To answer, copy the turn ID from the issue notice. To request a revision, comment on the issue (open or closed) or on the tracked PR. Write access or higher is required. The mention must start the comment; the optional `[bot]` suffix is accepted.

   ```text
   @my-devbot answer <turn-id> Use the existing API.
   @my-devbot revise Add a test for the empty state.
   @my-devbot retry
   ```

   `answer` only acts on that exact pending clarification. `revise` continues the saved session after publication or a recoverable block. `retry` only retries an exhausted publication of the *same validated changes*. Commands on an unrelated thread, edited comments, bot events, stale question IDs, unauthorized actors and repos are ignored. Issue/PR conversation comments, submitted review bodies and new inline PR comments are supported; PR reviews are optional subscriptions.
4. The worker requires the turn's exact structured result, a nonempty verified file diff and success from a configured independent validator on the exact candidate bytes. The gateway uses GitHub's compare-and-set `createCommitOnBranch` mutation, then confirms the commit and PR, posts the PR link, and explicitly closes the original issue only after a fresh check of the open PR/head. Revisions update that PR's head branch and do not close the issue again. Devbot never merges or force-pushes. A mismatched, missing, closed or merged PR is not replaced; an unexpected branch move stops publication.

## VPS: GitHub App and gateway

Use Node 24 and npm for development/build, with built-in `node:sqlite` on the gateway. Production Compose runs one Node process behind Caddy. Use persistent storage for SQLite and keep NTP/time synchronization working on both hosts.

1. Create a GitHub App installed only on selected repositories. Set its webhook URL to `https://<gateway-host>/github/webhook`, with SSL verification enabled. Give it **Contents**, **Issues** and **Pull requests** read/write and **Metadata** read (implicit). Do **not** grant **Workflows** write, Actions write, Secrets, Administration, or organization-wide permissions. Subscribe to **Issues**, **Issue comment**, and optionally **Pull request review** / **Pull request review comment**. Allow this App to create PRs if the repo has a restrictive creation policy. Keep branch rules and human merge/review requirements; allow App commits only to the reserved bot branch namespace if using rulesets.
2. Copy `deploy/gateway.example.json` to `deploy/gateway.json`. Set the numeric App ID, App bot login (`<app-slug>[bot]`), repository full name and numeric repo ID, numeric installation ID, trigger label, and optional GitHub login allowlist. Create the trigger label in each repo. Use the GitHub App settings, installation URL, and repo metadata/webhook delivery details to determine these IDs; never derive them from local paths. Optional `baseBranch` is covered below.
3. Put the App's PEM key in `deploy/secrets/app-private-key.pem`, the GitHub webhook secret in `deploy/secrets/webhook-secret`, and an independent random URL-safe worker bearer (at least 32 characters) in `deploy/secrets/worker-token`. Generate secrets locally in your secret manager. Keep these files untracked and readable by the gateway container user (Node UID 1000 in the supplied image); for local Compose file-backed secrets, host file permissions still matter. Do not put the PEM or webhook secret on the LAN.
4. Copy `deploy/.env.example` to `deploy/.env`, point public DNS at the VPS, and allow 80/443 for Caddy and certificate issuance. Do not expose gateway container port 8080. From this project directory, the operator can start it with:

   ```bash
   docker compose --env-file deploy/.env -f deploy/compose.yaml up -d --build
   ```

   `/healthz` only verifies process availability. The HTTPS worker endpoints also require the scoped worker bearer. Consider an ingress allowlist for `/worker/*` if the LAN's public egress IP is stable. The bare Node service uses `DEVBOT_GATEWAY_CONFIG`, `DEVBOT_DB`, `HOST` (loopback by default), `PORT` (8080) and `DEVBOT_GITHUB_PRIVATE_KEY`, `DEVBOT_WEBHOOK_SECRET`, `DEVBOT_WORKER_TOKEN` (prefer their `_FILE` variants).
5. Back up SQLite with the SQLite online backup API or a consistent snapshot including WAL; do not copy just the live `.sqlite` file. Back up before upgrades and do not run multiple gateway replicas against the same database.

### Default branch or `staging`

By default Devbot reads the remote repository's **default** branch from GitHub. To use `staging`, add `"baseBranch": "staging"` to the `example-org/example-repo` entry in `deploy/gateway.json`:

```json
{
  "name": "example-org/example-repo",
  "id": 123456789,
  "installation": 12345678,
  "label": "devbot",
  "baseBranch": "staging"
}
```

The gateway is the single source of truth for base selection; the worker's separate mapping below controls only local paths/auth/validation. The explicit branch must exist **on GitHub**, not just locally. The worker fetches that exact named remote ref and starts the worktree at the GitHub-resolved commit, never a local `staging` checkout. The resolved branch and commit are persisted, so later config changes affect new issues only. `staging` remains the PR target on subsequent revisions. If that remote ref is missing at intake, Devbot posts a blocker and does not fall back; fix the branch/config and reapply the label. GitHub closing keywords may not close an issue when a PR targets a nondefault branch, so Devbot references the issue by URL and still explicitly closes it after verifying the PR.

## LAN: use your existing clone

1. Use OpenChamber **2.8.1** (its SDK is pinned to this version). This MVP targets a Linux LAN server or Linux container with Git and, when applicable, OpenSSH. OpenCode must access the same checkout and worktree paths as the OpenChamber service. Add the main checkout in OpenChamber as a project. Load the supplied V2 [`devbot-builder` OpenCode agent](deploy/opencode.devbot.example.jsonc) into the server's trusted global config, or install an equivalent deny-by-default edit-only agent. Verify that the exact configured agent ID exists and is selected; do not use unrestricted `build` as a substitute. Disable any host/session-wide automatic approval and review admins' effective policies and loaded project plugins.
2. `npm ci` and `npm run build:extension`. In the LAN instance's **Settings → Extensions**, add the **absolute server-local path** to `dist/extension` (or copy that complete folder there first). Approve the service, session control and transcript/background-content capabilities shown. The extension has no rail panel and uses `keepRunning`; no app window is required. It does **not** request permission/form answering grants.
3. Copy `deploy/worker.example.json` to `<OPENCHAMBER_DATA_DIR>/guest-data/devbot/config.json` on the **server/container**, and set mode `0600` and ownership to the OpenChamber service user. The default server data directory is `~/.config/openchamber`; the host passes this extension's directory as `OPENCHAMBER_SERVICE_DATA_DIR`. Set the HTTPS gateway origin, the same random worker bearer as the VPS, a configured `provider-id/model-id`, and the restricted agent. Missing config can be added while the extension is running; pause/resume the extension for changes to an already loaded configuration.
4. Set the explicit mapping from `owner/repo` to each existing clone's absolute path. For example, if the host mounts a checkout at `/srv/repositories/example-repo`, the LAN entry is:

   ```json
   {
     "repositories": {
       "example-org/example-repo": {
         "directory": "/srv/repositories/example-repo",
         "worktrees": "/srv/devbot-worktrees",
         "validator": ["/usr/local/libexec/devbot-validate-node", "devbot-node-check:local"]
       }
     }
   }
   ```

   The repo's name is matched case-insensitively against the single local `origin` GitHub URL (HTTPS, `git@github.com:owner/repo.git`, or `ssh://git@github.com/owner/repo.git`). A different owner, a different host, a missing mapping, unsafe clone Git configuration or origin mismatch stops the job. It never searches by basename or consumes a path from webhook text. Use a worktree root outside the checkout, operator-owned and writable by the LAN service; use only new, reserved `devbot/*` branches. Creating the worktree/fetching writes refs, objects and worktree metadata in the clone's Git directory, but Devbot never switches your checkout's branch, overwrites its index or changes its tracked files. The main checkout may be dirty. Avoid reusing shallow, filtered or otherwise specialized clones.
5. Public repos may use HTTPS. For private repos, use SSH `origin` and a **read-only deploy key** registered for that repo. Set `"sshIdentity": "/absolute/path/to/read-only-key"` in its LAN entry and pin GitHub's verified host key in the OpenChamber service user's `known_hosts`. The checkout must already be accessible; the worker has no interactive credential prompt, no SSH agent forwarding, and doesn't rely on shell profiles, arbitrary inherited env, credential helpers or user-supplied SSH config. Existing clones that require such mechanisms may need a separate verified clone/credential for the service.
6. Use an operator-controlled validator **outside** the repo. Its configured absolute executable and fixed arguments receive the disposable snapshot path as the final argument, with a minimal env and no `.git`. Success is exit zero within 180 seconds; missing binaries, failed assertions, excessive output or changed snapshots fail closed. Install `deploy/devbot-validate-node` with mode `0755` at the configured path if using the example. It needs a trusted pre-pulled Linux image with Node/npm, GNU `timeout` and any needed preinstalled dependencies. It runs tests with network disabled and without Docker socket, credentials, or extra mounts inside the container. Prefer a dedicated/rootless container engine rather than granting the service a host's root-equivalent Docker socket. Do not use unrestricted shell execution of agent-edited code on the LAN. For stronger assurance, place a fixed acceptance suite in the validator image outside the repo; `npm test` alone allows the candidate to alter its own tests or test script.

## Trust, upkeep and recovery

- **Worktrees are not security sandboxes.** Only connect trusted repos and maintainers. Issue text, repo code, project-local config/agents/plugins, model output and validators may be malicious. Keep OpenChamber/OpenCode on a dedicated low-privilege account or isolated host/container with minimal file and network access. That service user can read Devbot's worker token and read-only deploy key; basic permission rules and file modes do not isolate arbitrary code running under the same UID. Protect the LAN worker and the VPS separately. The worker bearer cannot mint GitHub App tokens; it can claim/report jobs, so treat theft as compromise and rotate both ends. The gateway necessarily sees candidate file contents temporarily to create commits. Backups, provider requests, repo source and issue text can be sensitive. Question syntax reduces casual exfiltration, but it cannot prove text contains no confidential material.
- Devbot does not approve agent permissions. The agent requests GitHub clarification with a short one-line structured outcome. Native permission/form/page waits are intentionally local-only; if blocked, inspect the session in OpenChamber (no GitHub approval command), complete or dismiss the wait there, then request a revision only when it is idle. Do not move the session, change its selected agent or edit/stage/commit in its worktree during automation. SDK `send` reuses the session's selection and offers no explicit agent override. The LAN worktree's local branch stays rooted at its starting commit; its edited files are preserved, and the **remote** bot branch holds the published commits. A later `revise` uses the fetched PR head as its baseline and checks the working files agree before a new published revision.
- OpenChamber session events are at-most-once; the extension journals relevant callback hints, but also polls SDK status and accepts only exact, nonce-correlated outcomes, never idle or a callback on its own. Only a fresh VPS claim acknowledgment authorizes an SDK start or send. An interruption in that claim handshake blocks the turn and lets other jobs run. If the SDK call may have happened, Devbot reconciles within the deadline without replaying it or using a prior reply. For an existing session, inspect the chat, then restate any undelivered answer or request in a fresh `revise` command. Reapply the label only if Devbot says no session was dispatched. If Devbot cannot identify an ambiguously created session, it blocks rather than create a second one. Pausing the extension retains config/journal; **uninstalling deletes service data**. No automatic recovery from losing both the VPS SQLite state and the LAN session state, automatic rebases, retargeting, title-based adoption, or replacement of missing sessions/PRs.
- Publication retries are checkpointed and bounded, including unknown results of GitHub commit/PR requests. On `publish-failed`, confirm App permissions, availability and branch rules, then ask `@my-devbot retry`. For an unstarted `worktree-unavailable` blocker, correct the mapping/origin/credential and reapply the label; a previously dispatched session is never restarted from a label. Inspect a stale PR/branch manually; there is no force-push or automatic repair. Component outages or a saturated inbox can require manually redelivering a missed GitHub webhook. Do not reuse branches for unrelated work. This is a same-repo PR: existing CI can execute edited application code even when workflow files are unchanged. Require human review for merges; don't expose privileged tokens, reusable artifacts or secrets to checks running bot-branch code. Changes to protected CI/agent paths, credential-like files, symlinks, submodules and executable/mode changes are not published, but path filtering is not a sandbox.
- One gateway, one LAN worker and one active dispatched turn at a time; the queue can still advance while another issue awaits an answer. Defaults: 5 s polling, 45 min turn limit, 50 queued/running/publishing tasks, 1,000 queued webhooks, 30 turns per issue, 80 changed files, 256 KiB per changed file, 1 MiB changed contents, 4,000 tracked files, 32 MiB snapshot. The worker does not launch arbitrary commands from webhook or agent output. Retention is intentionally simple: deduplication/issue mappings are indefinite; rotate backups and monitor disk. No UI for clearing stale mappings.

## Verify

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run check:extension
DEVBOT_DOMAIN=devbot.example.org docker compose -f deploy/compose.yaml config --quiet
sh -n deploy/devbot-validate-node
```

Tests use synthetic credentials, a fake GitHub and OpenChamber boundary, durable SQLite and a local Git worktree fixture; no GitHub writes, real OpenChamber session, deployment, or real secrets are needed. The extension package is checked with the released SDK validator and a spawned loopback service; this does not replace a live integration test.

**Before enabling a real repo:** on an expendable repo and the exact LAN instance, verify App installation token minting and role reads; webhook receipt and duplicate redelivery; configured SSH/HTTPS fetch and allowed project/worktree visibility in the OpenChamber sidebar; restricted agent selection on start **and send**; label → clarification → pause/resume → answer → validated PR/link/issue-close → PR revision on the same session; staging targeting; validator isolation and repository CI; rulesets and GitHub GraphQL commit compatibility; TLS certificate issuance and service/SQLite restart. These live checks have not been performed here.

Upstream contract references: [released service contract](https://github.com/openchamber/openchamber/blob/v2.8.1/packages/sdk/GUEST_SERVICES.md), [service API and events](https://github.com/openchamber/openchamber/blob/v2.8.1/packages/docs/content/docs/sdk/host.mdx), and [OpenCode V2 permissions](https://opencode.ai/docs/permissions). SDK `sessions.start` accepts a pre-existing directory; it does not provision worktrees or attach a native issue chip.
