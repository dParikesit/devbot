# Devbot

Apply a label to a GitHub issue to start one persistent OpenChamber session in a dedicated worktree. Devbot checks the worktree, opens a PR, and closes the issue only after verifying that the tracked PR merged. It updates GitHub's native issue status and the **Status** field on Projects that already contain the issue. A revision continues the same session and updates the same PR. Devbot does not run project tests or merge PRs.

**What runs where:** GitHub sends signed webhooks to the **VPS gateway**. The **LAN worker**, running in your existing OpenChamber, polls the gateway over HTTPS and works in your existing clone. The VPS never connects to the LAN. Keep OpenChamber and OpenCode private.

## Setup: from an empty installation to the first PR

The examples use `dParikesit/devbot`, `devbot.homelab.dparikesit.com`, an App slug of `my-devbot`, and a LAN instance ID of `openchamber`. Replace the example IDs, App slug, path and model with your own. Try the whole flow on a disposable repository before enabling a real one.

**Before you begin**

- **GitHub:** You need permission to register a GitHub App and to install it on the target repository, or someone who can approve the installation. Install only on repositories you trust.
- **VPS:** Have a Devbot checkout, Docker Engine and Compose, OpenSSL, working DNS and an existing HTTPS reverse proxy. Compose runs only the gateway; it does not manage TLS. Keep persistent disk space for SQLite.
- **LAN:** Use your existing authenticated OpenChamber **2.8.1** on Linux, with its existing OpenCode runtime and a configured model. Have a Devbot checkout to build the extension, Node 24/npm, and Git. Use OpenSSH for private clones. Both hosts need synchronized clocks. No separate runtime, account, managed OpenCode policy, or new provider or agent is required.

### 1. VPS — generate the webhook secret

Run VPS commands from the Devbot checkout root. Keep live files untracked. Generate the secret once; do not overwrite it on an existing installation.

```sh
(
  umask 077
  mkdir -p deploy/secrets
  set -C
  openssl rand -hex 32 > deploy/secrets/webhook-secret
)
```

Use a private editor or secret manager to copy that value into GitHub in step 2. It is **not** the LAN instance token.

### 2. GitHub — register the App and generate its PEM

Go to **Settings → Developer settings → GitHub Apps → New GitHub App** (use the organization's settings for an org-owned App).

| Registration field | Set it to |
| --- | --- |
| GitHub App name | A unique name, e.g. `my-devbot` if available |
| Homepage URL | `https://github.com/dParikesit/devbot` or another appropriate project or owner URL |
| Webhook | **Active**; URL `https://devbot.homelab.dparikesit.com/github/webhook`; secret from step 1; **Enable SSL verification** |
| User authorization / setup | No OAuth: leave callback and setup URLs blank; leave **Request user authorization (OAuth) during installation** and **Enable Device Flow** unchecked |
| Repository permissions | **Contents**, **Issues**, **Pull requests**: **Read & write**. **Metadata**: **Read-only** (implicit). Leave other repository permissions at **No access**. |
| Organization permissions | For organization Projects, grant **Projects: Read & write** on the installation that owns the Projects. No Project webhook is needed. For personal Projects, see [Project access](#project-access). |
| Subscribe to events | **Issues**, **Issue comment**, and **Pull request** (Devbot processes `pull_request.closed` for verified merges and local cleanup). A conversation comment on a PR is an **Issue comment**. Optional: **Pull request review** for submitted review bodies and **Pull request review comment** for inline comments. |
| Where can this GitHub App be installed? | **Only on this account** unless a different account needs to install it. See [other owners and organizations](#other-owners-and-organizations). |

After creating the App, note its **App ID** and slug. Under **Private keys**, click **Generate a private key** and download the PEM. Transfer it securely to the **VPS**, for example as `$HOME/devbot-app.private-key.pem`, and install it from the VPS checkout root:

```sh
test -e deploy/secrets/app-private-key.pem ||
  install -m 0600 "$HOME/devbot-app.private-key.pem" deploy/secrets/app-private-key.pem
```

Keep the PEM and webhook secret off the LAN. The PEM lets the gateway authenticate as the App and mint installation tokens; the webhook secret lets it verify GitHub's signature. Protect any extra copies.

### 3. GitHub — install the App, collect IDs and create the trigger label

In the App settings, choose **Install App → Install → Only select repositories**, and select the target repo. In that repo, create the label `devbot` (or use another label and match it in TOML). If the repo restricts PR creation, allow the App to open PRs. Keep required reviews and branch protections; if using rulesets, allow App commits only in the reserved `devbot/*` branch namespace.

Three different numbers go in `deploy/gateway.toml`:

| TOML field | Where to get it |
| --- | --- |
| `appId` | **App ID** on the App's settings page, not its Client ID |
| `repo.dParikesit.devbot.id` | `gh api repos/dParikesit/devbot --jq '.id'` from a workstation authenticated to GitHub with access to the repo |
| `repo.dParikesit.devbot.installation` | Open **Installed GitHub Apps → Configure** for this App on the target account. The final number in `https://github.com/settings/installations/<installation-id>` (personal) or `https://github.com/organizations/<org>/settings/installations/<installation-id>` (org) is the installation ID. |

### 4. LAN — prepare the clone

1. Add the existing repo clone as an OpenChamber project. Use a normal full clone with exactly one `origin` pointing to the mapped GitHub repo. Run `git -C /mnt/opencode/DerauLabs/devbot rev-parse --show-toplevel` **in the OpenChamber service's filesystem** (inside its container if applicable). The canonical, absolute checkout path is the TOML `local` value; it must not be a symlink or overlap the private service data directory. OpenCode must see the same clone and worktree paths. Devbot updates Git refs and worktree metadata without switching the original clone's branch or rewriting its index or files. For a public HTTPS clone use `sshIdentity = "none"`; for a private clone [set up a read-only deploy key](#private-clones).
2. Keep OpenChamber authentication enabled for trusted operators. Pick a concrete, configured model from your existing setup. Optionally choose an existing agent that can receive a primary prompt (for example `build` or an already installed `devbot-builder`). Verify both in the relevant project/worktree context, not just in a global picker. Devbot does not install or edit profiles, provider settings, plugins, MCP, tool permissions, or auto-approve permissions.

### 5. VPS — write the repo mapping and generate the instance token

From the VPS checkout root, copy the [sample TOML](deploy/gateway.example.toml) if `deploy/gateway.toml` doesn't exist. For a new instance, generate a distinct token from 32 random bytes (unpadded Base64 URL):

```sh
test -e deploy/gateway.toml ||
  install -m 0600 deploy/gateway.example.toml deploy/gateway.toml
(
  umask 077
  set -C
  openssl rand -base64 32 | tr '/+' '_-' | tr -d '=' > deploy/secrets/instance-openchamber.bootstrap
)
```

Edit `deploy/gateway.toml` privately. Replace the placeholder IDs with step 3's values and `REPLACE_WITH_GENERATED_TOKEN` with the token you just generated. Use this same token in the LAN panel in step 7; never reuse it for another instance or as the webhook secret. Keep it in a secret manager if you need to enter it later; remove the temporary bootstrap file once no longer needed.

```toml
appId = 123456
botLogin = "my-devbot[bot]"

[instances.openchamber]
token = "REPLACE_WITH_GENERATED_TOKEN"
model = "openai/gpt-6.2-sol-ultrafast" # Example only; use a concrete model available on your LAN server.
# agent = "build" # Optional: an existing primary-capable agent ID.
pollSeconds = 5
turnMinutes = 45
# maxConcurrentTurns = 8

[repo.dParikesit.devbot]
remote = "dParikesit/devbot"
id = 123456789
installation = 12345678
instance = "openchamber"
label = "devbot"
local = "/mnt/opencode/DerauLabs/devbot"
worktreeRoot = "devbot"
sshIdentity = "none"
# baseBranch = "staging"
# actors = ["dparikesit"]
# maxConcurrentTurns = 5
```

- `remote` must match the table's owner/repo (case-insensitive); quote any TOML segment containing a dot, e.g. `[repo.example."service.dev"]`. Each repo maps to exactly one instance. The instance table name is the case-sensitive lowercase ID; no separate `id` field is needed in that table.
- `local` is the **LAN** path from step 4, not a VPS mount. `worktreeRoot` is a short lowercase bucket name, not a path (default `default`); actual worktrees are under `<service-data>/worktrees/<bucket>/`.
- `model` is a concrete `provider/model` ID, not a label or `openchamber/auto`. `agent`, when set, is a case-sensitive ID starting with a letter or digit and containing only ASCII letters, digits, `.`, `_` or `-` (up to 128 characters). Omit `agent` only if you want OpenChamber to resolve its normal agent default for **new** Devbot sessions; Devbot does not enumerate or pick an installed profile. Keep an explicit agent if the exact agent matters for every new session. `agent = "devbot-builder"` remains valid if that agent is installed. Both values come from trusted TOML and are accepted in the LAN panel; issue and comment text cannot set them.
- Leave `baseBranch` unset to use the **GitHub default branch**, not the LAN checkout's branch. Set it to an existing remote branch (e.g. `staging`) to override. At intake Devbot records the branch and its commit. Before the first durable offer of a new issue, the gateway resolves that **same** branch again and accepts only the same commit or a verified fast-forward. It saves the new pin with the first offer. Missing, rewritten or unverifiable bases block that issue; Devbot does not use the stale intake commit.
- The worker fetches the branch into a private ref just before creating the worktree and checks that the offered pin is still in the fetched history. If the branch fast-forwards again after the gateway read, the worktree still uses the offered pin; if it no longer contains that commit or cannot be fetched, Devbot stops. Devbot never runs `git pull` in the original checkout, and it never re-pins a repeated offer, clarification, or revision.
- `actors` optionally restricts who can trigger **any** Devbot action; it never grants GitHub access. A maintainer/admin must apply the label; replies and revisions require write access or higher. Omit `actors` to rely on those GitHub roles alone.
- `pollSeconds` controls how often the LAN worker checks the gateway (3–60, default 5); GitHub still sends events by webhook. `turnMinutes` is the worker's deadline for reconciling one dispatched turn (3–120, default 45, including downtime); it **does not abort** a running OpenChamber turn. Inspect the session locally if a turn times out.
- `maxConcurrentTurns` is a positive integer. Put it in an instance table to cap that worker across its repos; omit it for no per-instance cap. Put it in a repo table to override the default of **5** concurrent turns for that repo. Both limits apply to reserved turns, including offers the worker has not dispatched. Lowering a limit does not evict turns. A busy repo does not block eligible work in another repo, and the gateway-wide intake limit is separate. Publication is serialized.

Keep the TOML, App PEM and webhook secret private and readable by the gateway's mapped user (container UID `1000` by default; file-backed Compose secrets use host permissions). Don't loosen permissions to make mounts work. Do not copy the TOML to the LAN.

### 6. VPS — configure the existing HTTPS proxy and start the gateway

Point public DNS `A` (and `AAAA` only if the VPS serves IPv6) for `devbot.homelab.dparikesit.com` at the VPS. Configure that virtual host on your existing proxy with a trusted TLS certificate and renewal. Allow public TCP 443 to the proxy; use port 80 only if needed for redirects or certificate validation. Do not open port 8080 publicly.

For a proxy running on the VPS host, use the HTTP upstream `http://127.0.0.1:8080`. Compose publishes gateway port 8080 only to host loopback; `HOST=0.0.0.0` is the listener **inside** the container, not a host bind. Use Docker Engine 28 or later for loopback-only publishing; older versions can expose localhost-published ports to the same L2 network. For a proxy in a container, use the [same Docker network without a host port](#containerized-reverse-proxy).

Forward only these exact endpoints and methods, without redirects or rewrites. Preserve `?turns=1` on negotiated worker requests:

| Method and path | Gateway request-body cap |
| --- | ---: |
| `GET /healthz` | No body needed |
| `POST /github/webhook` | 1,048,576 bytes |
| `POST /worker/v1/config` | 1,024 bytes |
| `POST /worker/v1/next` | 1,024 bytes |
| `POST /worker/v1/next?turns=1` | 4,096 bytes |
| `POST /worker/v1/report` | 3,000,000 bytes |
| `POST /worker/v1/report?turns=1` | 3,000,000 bytes |

If the proxy uses a single body cap, allow at least **3,000,000 bytes**. Preserve `X-Hub-Signature-256`, `X-GitHub-Delivery` and `X-GitHub-Event` and the **exact webhook body bytes**. The gateway checks the HMAC before parsing GitHub's JSON; don't decode and re-encode the body. Preserve `Authorization`, `X-Devbot-Instance` and `X-Devbot-Config` for worker requests and `X-Devbot-Turns` in both directions. Do not log credentials or request bodies. If the LAN has a stable public egress IP, consider an ingress allowlist on the worker routes.

From the VPS checkout root (no `deploy/.env` required):

```sh
docker compose -f deploy/compose.yaml up -d --build
docker compose -f deploy/compose.yaml ps
docker compose -f deploy/compose.yaml logs --tail=100 gateway
curl -fsS https://devbot.homelab.dparikesit.com/healthz
```

Once the gateway is ready, `/healthz` should return `{"ok":true}`. That confirms reachability and process availability, **not** GitHub App access or LAN credentials. In GitHub's App settings, use **Advanced → Recent deliveries** to inspect delivery or redeliver a failed signed request now that the gateway is up.

### 7. LAN — install Devbot and verify the connection

From the LAN Devbot checkout:

```sh
npm ci
npm run build:extension
realpath dist/extension
```

In OpenChamber **Settings → Extensions**, add the absolute path printed above as seen by the OpenChamber server. Approve the service, session control and transcript capabilities. The default build does not request permission to answer approval prompts or forms.

In the **Devbot** panel enter only:

| Panel field | Example |
| --- | --- |
| HTTPS gateway URL | `https://devbot.homelab.dparikesit.com` (origin only, no path prefix) |
| Instance ID | `openchamber` |
| Instance token | The value from step 5 |

Click **Verify and save**, review the model and agent, then click **Confirm selection and save** if they are what you intended. The worker stores the accepted pair with the connection. A different model, agent, or switch to the host default pauses polling until confirmed locally; changing TOML alone does not authorize a new selection. This checks the connection, token and configuration shape, not catalog availability, Git or validation. The token is masked and never returned to the panel. The worker runs without an open panel.

### 8. GitHub — smoke-test a label, reply and revision

1. In the disposable repo, open a small issue asking for a one-line docs change. To exercise clarification, explicitly ask Devbot to get your choice of wording before editing. As a **maintainer/admin** allowed by `actors`, apply the configured `devbot` label. Look for the queued/started comments and one OpenChamber session in a `devbot/issue-<number>` worktree branch.
2. If Devbot posts a clarification, copy its exact turn ID and post a new issue comment starting with `@my-devbot answer <turn-id> Use the wording "Devbot smoke test."`. Replace `my-devbot` and `<turn-id>`. The same session should resume and produce one open PR targeting the chosen base. Check **Development** on both pages: the issue should list that PR, and the PR should list that issue. The issue should stay open and, if the preview is available, show **In review**.
3. On the tracked PR's Conversation tab, post `@my-devbot revise Change the wording to "Devbot smoke test passed."` as a user with at least write access. Devbot should update the same PR and reuse the same session. You can also request a revision on the original issue if it was manually closed; Devbot does not reopen it.
4. Review and merge the tracked PR yourself. Verify the issue closes as completed, including with `baseBranch = "staging"`. On a separate disposable issue, close the PR without merging and verify the issue stays open, native status returns to **Todo**, and the existing Project item returns to **Ready**. In both cases, verify the original worktree path and Git registration are retired and the local branch is removed, with a recovery archive retained. Devbot never merges.

In the smoke test, verify that the session uses the intended model and agent on **start and continuation**. Commands must start the comment; the optional `[bot]` suffix is accepted. Edited comments, unrelated threads, bot commands and stale turn IDs are ignored. `@my-devbot retry` retries only an exhausted publication of **the same captured changes**; it does not start a new turn.

Devbot tells the coding agent to run the relevant repository checks (tests, lint, type checks, and build as applicable) before reporting `ready`, and to report `blocked` if a required check fails or cannot run. Questions and early blockers do not require checks. Devbot verifies the turn and captures only allowed worktree changes, but does not independently run or verify project checks. Keep normal human review and branch protections.

## Optional: tool approvals from GitHub comments

This bridge is **off by default**. It needs an opt-in on the gateway instance, the gateway repository, and the LAN host. It uses the existing GitHub App installation, Issues and Issue comment events, and repository grants. It adds no GitHub permissions.

1. **Gateway operator:** In the intended instance and repository TOML tables, set `githubApprovals = true`. In that repository table set `approvalOperatorIds = [123456]` to the trusted approvers’ numeric GitHub account IDs. This list is separate from `actors`; it grants no intake, revision or publication authority. An approver must still have current repository access verified by GitHub. Apply the gateway config and leave other repositories off. To explicitly invalidate every outstanding reference for a repository while keeping it enabled, set or replace its `approvalEpoch` with a fresh UUID.
2. **LAN operator:** Build the separate artifact with `npm run build:extension -- --github-approvals`. In OpenChamber 2.8.1 or later, install `dist/extension-github-approvals` **in place of** the default Devbot artifact, using the same guest identity. Review and approve the new **session answers** capability in OpenChamber. Rebuilding or restarting Devbot does not grant it. OpenChamber’s capability can answer permissions and forms across sessions; Devbot uses only exact per-request tool answers in its own dedicated sessions. Approve this capability only if you trust the guest, LAN and gateway operators.
3. **LAN operator:** Retrieve the current policy pins for the already saved connection using the command below. Review the gateway, instance, and intended repositories with the gateway operator. Keep only the repository entries you intend to enable. Save the reviewed object as `github-approvals-v1.json` in the same service data directory as `bootstrap-v1.json`, owned by the service user and mode `0600`. A new `generation` UUID is needed each time you re-enable locally. `dedicatedSessions: true` confirms that operators will leave the opted-in Devbot session dedicated to its own run; inspect the request locally without initiating another prompt in that session.

```sh
node --input-type=module - /absolute/path/to/devbot-service-data <<'JS'
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const { gateway, instance, token } = JSON.parse(readFileSync(join(process.argv[2], 'bootstrap-v1.json'), 'utf8'));
const url = new URL(gateway);
if (url.protocol !== 'https:' || url.origin !== gateway) throw new Error('Expected the saved HTTPS gateway origin');
const headers = { authorization: `Bearer ${token}`, 'x-devbot-instance': instance, 'content-type': 'application/json' };
async function request(endpoint, body, extra = {}) {
  const response = await fetch(`${gateway}/worker/v1/${endpoint}`, {
    method: 'POST', redirect: 'error', headers: { ...headers, ...extra }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Gateway returned HTTP ${response.status}`);
  if (endpoint === 'approvals' && response.headers.get('x-devbot-approvals') !== '1') throw new Error('Gateway did not negotiate approvals');
  return response.json();
}
const { revision } = await request('config', {});
const { repositories } = await request('approvals', { kind: 'policies' }, {
  'x-devbot-config': revision, 'x-devbot-approvals': '1',
});
console.log(JSON.stringify({ gateway, instance, generation: randomUUID(), dedicatedSessions: true, repositories }, null, 2));
JS
```

**Approver:** When Devbot posts a reference on the original issue, inspect the exact pending tool request in OpenChamber before approving. Post a **new** issue comment containing exactly `@my-devbot approve <ref>` to allow it once or `@my-devbot deny <ref>` to deny (use the shown bot and reference). Submit it on the original issue, with no Markdown, extra text or edited comment. A command from a PR, another issue, a bot or an identified App-mediated comment cannot grant permission. The gateway checks the signed delivery and re-reads both the exact comment and the approver's repository access before handing off the first verified decision. A later comment cannot overwrite that decision. If you change your mind or the reference is unusable, settle the request in OpenChamber. The notice intentionally contains no request ID, tool name, arguments, model text, paths or secrets.

**Verify and revoke:** Use a held, harmless permission in a new dedicated Devbot session, on a repository you intend to authorize. Confirm there is one notice on the original issue and that an unauthorized comment has no effect before testing a permitted **deny**. References expire after at most five minutes and no later than the turn deadline. OpenChamber 2.8.1 does not identify the exact prompt in permission events, so only a genuine callback received for a fresh, already-bound dedicated session qualifies. Early or missed callbacks, revisions, subagents, forms and pages remain local. Devbot tracks one active reference per turn; another request that arrives while it is outstanding stays local. A wait retains a scheduler slot; a local decision or ambiguous native reply never causes Devbot to re-answer or restart the agent.

To revoke immediately on the LAN, withdraw the OpenChamber session answers grant and remove the private opt-in file. On the gateway, disable either opt-in or rotate `approvalEpoch` and apply the new configuration. An observed disable and later re-enable creates a new durable policy generation even if the TOML otherwise matches. For an offline edit that the gateway never observed, rotate `approvalEpoch` before starting it again. Refresh the LAN pins and use a fresh local generation on re-enrollment. Revocation cannot recall an SDK call that already started. Keep LAN and gateway clocks synchronized so they agree on reference and claim expiry.

Older gateways do not serve the approval route, and older/default workers do not request it; normal turns still work without the bridge. Let any active approval turn reconcile before switching to an older worker that cannot read its journal. An old gateway binary must not open an upgraded SQLite file.

## Issue status and close on merge

- **Todo** is queued for a new turn, including answers and revisions. **In progress** is queued when the worker reports the session/worktree binding, before a PR is needed. **In review** is queued when Devbot verifies an open PR and its published head. An unmerged close invalidates that review status and returns idle, open issues to **Todo** without dispatching a turn. A verified reopen restores **In review** unless a newer turn is active. Status follows that turn and its verified publication if work is already underway. Very fast turns may skip intermediate updates.
- [GitHub Issue Status](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issue-statuses) must be available on the repository (public preview). The App's existing repository **Issues: Read & write** permission is enough for native status. An account without the preview can still update Projects, publish, and close issues on merge.
- Devbot discovers the issue's visible, existing GitHub Projects (v2) items at each transition. It sets each item's single-select **Status** field using that Project's own option IDs. Devbot owns the transitions below; GitHub and Project automation may independently write status, including in response to Development linking. No board ID, membership changes, or GitHub built-in status sync is required.

| Devbot event | Native issue status | Project Status option |
| --- | --- | --- |
| Start, answer, or revision queued | Todo | Ready |
| Worker bound to session/worktree | In progress | In progress |
| Published PR and head verified | In review | In review |
| Tracked PR closes unmerged; issue open and no newer active turn | Todo | Ready |
| Tracked PR verified reopened; issue open and no newer active turn | In review | In review |
| Tracked merge verified and issue closed as completed | Done (GitHub sets it on close) | Done |

**Backlog** is for work not yet queued; Devbot never sets it. Each option is matched exactly first, then by a unique case-insensitive match (for example, **In Progress**). A Project without the required field or an unambiguous option is left unchanged. Zero visible Project items is a normal no-op. Devbot skips open-status moves on closed issues and does not move a reopened or not-planned issue to **Done** on a delayed retry.

- GitHub can [automatically close a linked issue](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/managing-auto-closing-issues) when its PR merges into the default branch. Devbot verifies the tracked merge against its saved target (including `staging`). Project **Done** requires evidence that the tracked PR closed the issue as completed or that the completed closure followed Devbot's recorded close request. Before sending a close, Devbot checks close/reopen history and fresh REST state. An issue reopened after the merge or after an ambiguous close is preserved. Missing or inconsistent evidence is retried within a bounded budget; see `merge close` logs if Devbot stops without completing the issue.
- Devbot's status and close requests run in one background lane. Native and Project status have independent, bounded retries. A Project failure does not retry a completed close or stop publication. GitHub does not offer an atomic conditional issue PATCH; an outside close or reopen between the last read and the write can still race.
- GitHub's PR webhooks do not identify the exact reopen event in the timeline. A same-second close cannot override a saved open observation or reopen signal, even if a timeline read appears complete. Devbot records exact tracked reopen signals when received, so they can prevent a stale reset or cleanup during an API outage. It waits for a verified closure with a strictly later `closed_at`, and logs when verification retries run out. Restoring review still requires a newer verified open state.

### Development sidebar link

Publishing a verified open PR queues a native link between the original issue and that PR. The gateway uses the public GraphQL [`addCloseIssueReferences`](https://docs.github.com/en/graphql/reference/issues#mutation-addcloseissuereferences) mutation, added in the [August 26, 2026 schema](https://docs.github.com/en/graphql/overview/changelog/2026#schema-changes-for-2026-08-26). It checks the issue's `closedByPullRequestsReferences` before writing and in the mutation response. A revision or restart can therefore reuse the exact PR without duplicating a link, removing other links, or changing anyone's description. This works with the configured base; the gateway never retargets the PR.

Development is the primary link. Publication and revision notices omit the PR URL, and generated PR text avoids [autolinkable issue references](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/autolinked-references-and-urls). Devbot verifies the saved issue marker and links only the mapped, same-repository issue and PR, including non-default bases. Existing PR descriptions and posted comments remain as written.

Linkage uses the existing repository installation token. An old PR is eligible at its next verified open revision. A verified closed PR is checked for an existing link; Devbot does not try to add one after close. If an edge is absent on the closed PR or cannot be confirmed after eight attempts, Devbot can post one fallback notice with the verified PR's URL. An older publication notice replaces that fallback only if GitHub confirms that Devbot already posted the same URL. GitHub documents a limit of ten links.

### Local cleanup after PR close

After a tracked PR closes with or without merging, the LAN worker retires the Devbot worktree and removes its local branch when it can prove that it created both and that the checkout matches the published Git tree. Adopted worktrees and worktrees created before the worker recorded this proof require local review. The cleanup request survives restarts and runs separately from status updates and issue closure. An unmerged close does not complete the issue or Project. The remote branch, OpenChamber session and primary checkout stay in place.

Devbot never purges a checkout directory automatically. Before removing the Git registration, it takes Git's `index.lock`, checks that every staged object is covered by the base commit, and pins that commit with a recovery ref. A changed, split, sparse, conflicted, or resolve-undo index is left registered rather than archived with objects Git maintenance could prune.

A successful cleanup logs `local-archived`: the canonical path and active Git registration are gone, and the local branch is removed. The archive consists of the sibling path `<worktree>.cleanup-<id>`, the original Git admin directory (including its index) at `<git-common-dir>/devbot-recovery/<id>`, and a private `refs/devbot/recovery/<id>` ref that keeps the base commit available. The archived `.git` link refers to the former registration; the two directories and the recovery ref belong together. Review the archive on the LAN before any manual removal.

Cleanup checks for an idle session and a still-closed PR, and fences Devbot revisions while acting. An owned Git worktree lock protects the registration and index from `git worktree prune` across the directory rename and atomic backlink update, including during rollback. Devbot honors existing worktree locks. If a PR reopens before retirement completes, the worker restores the original checkout when it can verify the artifacts and the path is vacant. It also repairs a stale, empty, or partial backlink from an older interrupted move when the checkpoint identifies both artifacts and no other registration claims them. A verified rollback releases the fence after reconnecting. Unverified or interrupted states may require local review; check `local cleanup` in the gateway logs for the result and cleanup ID. An external Git checkout or PR reopen can still race the final checks. The gateway does not scan already-closed historical PRs.

The gateway verifies the issue marker, author, PR number, both repository IDs, base, branch and published head before offering new cleanup and again at each claim. A matching open REST read defers a signed close across restarts. The creation receipt binds the original turn to the directory, common Git directory, registration, branch and HEAD history. The worker compares the literal filename bytes (including a leading U+FEFF), raw file bytes and modes with the verified published Git tree. Extra, ignored or unrepresentable entries, ambiguous/detached checkouts or ongoing bisect/rebase/sequencer operations prevent retirement. A branch shadowing a packed copy is never deleted: rewriting `packed-refs` could lose shared metadata. Unrelated packed refs remain eligible.

Cleanup requires Git's `files` ref backend and `rev-parse --show-ref-format`, 64-bit Linux x86-64/arm64, `/proc`, and `/usr/bin/python3` with the standard library. The filesystem must support listing visible extended attributes and inode flags. Unknown metadata, unexpected modes/ownership, links or mount boundaries retain the data. No administrator-only metadata guarantee is implied. Leave checkouts and archives alone while the worker is acting; external writers and PR changes cannot be locked atomically with local Git.

Cleanup uses worker protocol **5** independently of turn negotiation. A worker and gateway must both support that cleanup version to use it. With negotiated turns, unrelated active jobs do not prevent cleanup. If upgrading from an earlier cleanup protocol, pause the old worker and let any in-flight operation finish first. There is no backfill of creation receipts; inspect earlier incomplete cleanup attempts locally.

### Project access

- **Organization Projects:** use the GitHub App and have the installation owner approve the **organization Projects** permission, not repository Projects. Devbot requests a separate installation token with organization Projects write and read access to issues in the mapped repository. Its normal repository token and permissions stay unchanged.
- **Personal Projects, or boards outside that installation:** an installation token cannot administer a personal account's Projects. For these, optionally set `projectTokenFile = "/run/secrets/project_rocket"` in that repository's gateway TOML table. Mount a file containing a [classic personal access token](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/automating-projects-using-actions#example-workflow-authenticating-with-a-personal-access-token) at that path on the gateway (use the same Compose secret pattern as [file-backed instance tokens](#file-backed-instance-tokens)). Use an account with write access to **all** intended boards and read access to the issue: `project` scope, plus `repo` for private repositories. The token replaces the installation token **only for Project reads and writes** for that repo. It is never sent to the LAN. Keep it private, set an expiration and rotate it.
- GitHub can omit Projects the credential cannot see; an empty membership list cannot prove there are no private boards. After setup, test with an issue already on each intended board and check the **Ready → In progress → In review → Done** transitions.
- To recover one tracked issue after fixing Project access, membership or configuration, post `@my-devbot sync-project` as a new comment on that **issue** (substitute the App slug). The sender needs repository write access or higher and must be allowed by `actors`, if configured. Devbot retries the latest saved Project status with a fresh retry budget, including after retries have exhausted. The command does not redispatch a turn, reapply the label, update native Issue Status, or close the issue. It does not add an issue to any board. Check the linked Project or gateway logs for the result.

## Optional setups

### Containerized reverse proxy

Attach your existing proxy and the gateway to the same private Docker network. Use `http://gateway:8080` as the upstream, not `localhost` in the proxy container, and don't publish any gateway port. For example, provision a dedicated external network named `devbot-proxy`, attach the proxy to it, and create this local `deploy/compose.proxy.yaml`:

```yaml
services:
  gateway:
    ports: !reset []
    networks: [devbot-proxy]
networks:
  devbot-proxy:
    external: true
```

Use `docker compose -f deploy/compose.yaml -f deploy/compose.proxy.yaml up -d --build` and the same two `-f` flags for `ps`, `logs`, and recreation. `!reset []` removes the inherited host port mapping; an ordinary empty `ports` list in an override does not.

### Other owners and organizations

A private App (**Only on this account**) can be installed only on its owning account; that is separate from whether the repo itself is public or private. For other accounts, register an App owned by the target organization or make your App publicly installable (**Any account**) and ask the target account's authorized installer to approve it for selected repos. Being a contributor does not grant installation or trigger rights. A publicly installable App is not a wildcard: Devbot accepts only repositories explicitly mapped by name, numeric repo ID and installation ID, each with a trusted LAN checkout. One gateway is configured for one App identity.

### Private clones

Use an SSH `origin` matching the mapped repo, e.g. `git@github.com:dParikesit/devbot.git`, and set `sshIdentity = "deploy-key"`. On GitHub, add the SSH **public** key under the repository's **Settings → Deploy keys** without write access. On the LAN, install the corresponding private key at `<service-data>/ssh/dparikesit/devbot` (lowercase owner/repo, no extension), as a regular file owned by the OpenChamber service UID with mode `0600` and no symlinked parents. Pin GitHub's verified host key in that user's `known_hosts`. The worker fetches with this key; it does not use an SSH agent, credential helper or interactive prompt. The gateway publishes through the GitHub App, not with the deploy key.

`<service-data>` is the `OPENCHAMBER_SERVICE_DATA_DIR` supplied by OpenChamber, normally `<OPENCHAMBER_DATA_DIR>/guest-data/devbot`.

### File-backed instance tokens

To keep the token out of the TOML, replace `token` with `tokenFile = "/run/secrets/instance_openchamber"` and add `instance_openchamber` to the gateway's Compose `secrets` list and the top-level secrets:

```yaml
secrets:
  instance_openchamber:
    file: ./secrets/instance-openchamber
```

Use exactly one of `token` and `tokenFile`, with a distinct generated token and mount for each instance.

## Troubleshooting

- **Gateway doesn't start or health fails:** check `docker compose -f deploy/compose.yaml logs --tail=100 gateway` (include the optional override if used), file ownership, TOML, secret mounts and the persistent volume. With the host proxy layout, compare `curl -fsS http://127.0.0.1:8080/healthz` on the VPS to the public HTTPS check; if only HTTPS fails, check DNS, TLS and proxy routing.
- **Health works but the LAN panel can't verify:** check the exact HTTPS origin, all three `/worker/v1/` routes and forwarded auth headers, CA trust, the instance ID and its matching token. A `401` means bad credentials; `409` on next/report means a stale config revision. The panel requires the token on every save. If save times out, read the panel status before retrying.
- **GitHub delivery fails or no job queues:** inspect the signed delivery in the App settings. A signature error suggests a wrong webhook secret or altered body; `413` means a payload exceeded a body cap. A `202` is not proof of a queued job: confirm the correct event, repo and installation IDs, label, actor permissions/allowlist and target branch. Redeliver failed requests after fixing their cause.
- **Worktree or diff blocked:** check the repo is visible to the deployed UID at the exact path, the single `origin` and SSH key match, and the worktree has unstaged, permitted changes without local commits. For an undispatched `worktree-unavailable` issue, correct the setup and reapply the label if Devbot indicates no session was dispatched. Never delete the worktree or state to force a retry.
- **Base refresh blocked:** check the selected branch and GitHub access. If the branch was rewritten, verify the new history before reapplying the label. Reapplying starts a new intake only for an issue that Devbot blocked before dispatch with this reason. Other queued jobs can still proceed.
- **Model or agent unavailable:** use your OpenChamber worktree context to check the exact model and primary-capable agent IDs, provider availability and permissions. If the host rejects a start, Devbot does not substitute a selection or call start again. In 2.8.1 a returned session ID does not prove the prompt was dispatched; Devbot still needs a matching turn outcome. Inspect the LAN session and OpenChamber logs rather than assuming it ran.
- **Turn timed out or waits for permission:** check the saved session locally. Unless you opted in to [GitHub tool approvals](#optional-tool-approvals-from-github-comments), resolve permissions in OpenChamber. Native forms and pages always stay local. A timeout or interrupted dispatch can leave a local turn running; the worker will not blindly start or send it again.
- **Publication blocked:** inspect App permission, rulesets, availability and the PR/branch head. A missing, closed or merged PR isn't replaced, and an unexpected branch move stops publication. Use `retry` only when Devbot reports `publish-failed` and the cause is fixed.
- **Status didn't change or a merged issue stayed open:** check gateway logs and preview availability. Status retries are bounded per transition and never block PR publication. For closure, check that **Pull request** events are enabled, use the App's **Advanced → Recent deliveries** to redeliver a missed or failed `closed` event, and verify the exact tracked PR's head, author, marker and base. The gateway retries transient closure failures independently; it does not periodically scan old PRs.
- **Project Status didn't change:** check `project status` in gateway logs (separate from `issue status` and `merge close`). For `project-token-unavailable`, check installation approval or the mounted token file. For `no visible Project items`, check both issue membership and credential visibility. Check board write access for denied requests, and the exact field type and option spelling for `status-field-unavailable` or `status-option-unavailable`. After repairing it, use `sync-project` on the affected issue. Devbot continues with other accessible Projects and skips already-correct items on retry.
- **Reading failure comments:** issues receive fixed, actionable messages such as “Type checks failed” or “GitHub denied the request.” Devbot distinguishes retries from a stopped publication, and posts at most one automatic delay notice per publication turn. Raw agent/command output, paths, and GitHub response bodies stay out of comments. If the App cannot verify an actor's permission, or GitHub will not accept comments, check the sanitized gateway logs and LAN panel.

## Upkeep, safety and upgrades

- The gateway loads TOML and secrets at startup. After an edit, use `docker compose -f deploy/compose.yaml up -d --force-recreate gateway` (include the proxy override if used). After rotating an instance token, save the new token in its panel. Run one gateway and one worker per instance ID. Concurrent turns require negotiation; a compatible legacy worker runs one at a time and cannot take over outstanding concurrent turns. A failed or stale config fetch pauses worker activity rather than starting work on an unverified route. Change the panel's gateway URL or instance ID only while idle; changing them does not transfer sessions.
- Keep the same Compose project name when replacing an older deployment so it reuses `gateway-data`. If retiring a previously bundled proxy, stop and remove **only** its old container at cutover; don't delete volumes or change live TOML and secrets for the proxy change. Back up SQLite with its online backup API or a consistent snapshot including WAL. Back up the private LAN service data and worktrees as well. Pause retains local data; **uninstall deletes service data, including its worktrees**.
- The route digest pins the declared model and agent (including omission), not the effective host settings or permissions. Changing either value pauses already tracked work under the old route, including pending publication and future replies or revisions of previously tracked PRs. Restore the original TOML values and corresponding local acceptance to continue; a different runtime is for new issues, not an in-place migration. The 2.8.1 `sessions.send` API takes only the saved session ID and prompt. OpenChamber normally reuses the session's saved selections, but it can resolve defaults for missing or unreadable selections. Devbot cannot inspect or lock the effective selection through this API. Do not switch model/agent, change their configuration, move the session, or manually edit/stage/commit while relying on Devbot for that issue. The local branch remains at its starting commit; published commits are on the remote bot branch. Resume/revise does not adopt sessions by title or recreate a missing PR.
- **Worktrees and agent profiles are not security sandboxes.** Devbot uses the normal OpenChamber runtime with its normal privileges and configured plugins, MCP servers and tools. The VPS operator is trusted to route jobs and sees candidate contents. Same-UID code can read LAN credentials despite file permissions; protect `<service-data>`, including `bootstrap-v1.json` (mode `0600`), the journal and backups. Only connect trusted repos and maintainers and run trusted test commands. Don't expose privileged CI secrets or artifacts to bot-branch code. Additional isolation is optional. The App never force-pushes or merges.
- **Migrating from JSON:** stop intake and workers, and back up SQLite (including WAL), LAN data and worktrees. Translate old gateway metadata and LAN mappings into repo tables, move runtime settings to the instance table, and provision new instance tokens and the current worktree/key paths. Rebuild the gateway, forward the v1 routes, update the extension in place, then bootstrap the panel. Legacy `config.json` and the shared worker token are no longer used. A pre-version SQLite DB auto-upgrades only with no task rows or pending inbox/outbox; legacy active LAN journals also fail closed. Don't use a fresh DB to take over previously mapped issues. Resolve or retire them with the old version/operator, and use the new installation on untouched issues.

### Upgrading a TOML installation in place

1. Stop starting new Devbot issues and preferably let the current turn finish. Pause the LAN extension. Back up gateway SQLite and LAN service data and worktrees. Keep the existing GitHub App, HTTPS gateway/proxy, instance token, repo mapping, Compose project/volume and installed extension identity.
2. Keep your existing explicit `model` and `agent` unchanged to preserve the pinned route and session/worktree bindings. If the old TOML relied on the formerly implicit `devbot-builder`, set `agent = "devbot-builder"` **before** upgrading the gateway to preserve the old route.
3. **Gateway:** delete any `validator = "node"` lines from the live TOML; the new schema rejects the removed setting. Rebuild/recreate the gateway (`docker compose -f deploy/compose.yaml up -d --build gateway`, with the existing proxy override if used). SQLite schema **8** preserves existing lifecycle state and turn reservations and adds durable approval policy generations, references and receipts. Previously tracked tasks without a pinned issue identity can continue normally; they do not advertise approvals. If an older active turn has no matching original route at upgrade, it stays reserved; restore its original mapping to recover it. Add **Pull request** under the existing App's **Permissions & events** and save, keeping its current repository permission grants. For Project updates, configure [Project access](#project-access); the installation owner must approve any new permission from **Installed GitHub Apps → Configure**.
4. **LAN:** build the extension (`npm ci`, `npm run build:extension`) **in place** at its existing registered folder path, then resume it. Do not uninstall it. When upgrading from the old validator-based worker configuration, upgrade both components together; those older versions are incompatible with the current snapshot. Instances already on the current snapshot can use single-turn compatibility until both components support negotiation. The new worker requires neither the validator executable nor a validator container and runs no project tests itself. Existing accepted runtime settings, routes, sessions and worktrees are preserved. Confirm the same model and agent if the panel prompts; no global OpenCode changes are needed.
5. **Existing PRs/issues:** the old gateway closed issues when it opened the first PR. This release does not reopen those issues, rewrite old PRs or comments, or scan historical PRs. It can handle a matching merge delivery for a PR still tracked in the retained database. Inspect older issues and redeliver a recorded merge when appropriate.

Do not roll back just the extension or run an old gateway on the upgraded SQLite schema. If you need to restore a pre-upgrade backup, stop both components first and reconcile any intervening GitHub/LAN activity with the backup. Don't delete saved bindings or replace SQLite with an empty database to force progress.

The v6-to-v7 upgrade can recover a completed turn after a reply or revision has replaced it, using notices for the exact turn and its original route and binding. When v6 erased the result text or changes, the worker can still learn that the exact turn completed, but the gateway cannot acknowledge a replay of the erased payload. If only a gateway-generated base or PR failure remains, the old records may not prove completion. Keep the worker paused and preserve both backups while checking the exact turn ID against the issue history and original OpenChamber session. If you still have the pre-upgrade installation, let it reconcile the saved turn under the original route before upgrading. A missing ID is not a completion receipt.

## Development and verification

From the checkout root, with Node 24, npm, Docker Compose, Git and OpenSSL:

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run check:extension
docker compose --env-file /dev/null -f deploy/compose.yaml config --quiet
```

These checks need no production credentials and don't deploy anything. See [TESTING.md](TESTING.md) for results and the remaining live checks, and the [OpenChamber 2.8.1 service contract](https://github.com/openchamber/openchamber/blob/v2.8.1/packages/sdk/GUEST_SERVICES.md) for extension details.
