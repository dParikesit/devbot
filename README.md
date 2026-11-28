# Devbot

Apply a label to a GitHub issue to start one persistent OpenChamber session in a dedicated worktree. Devbot validates the changes, opens a PR for human review, and closes the issue after verifying the PR. A revision continues the same session and updates the same PR. Devbot does not merge.

**What runs where:** GitHub sends signed webhooks to the **VPS gateway**. The **LAN worker**, running in your existing OpenChamber, polls the gateway over HTTPS and works in your existing clone. The VPS never connects to the LAN. Keep OpenChamber and OpenCode private.

## Setup: from an empty installation to the first PR

The examples use `dParikesit/devbot`, `devbot.homelab.dparikesit.com`, an App slug of `my-devbot`, and a LAN instance ID of `openchamber`. Replace the example IDs, App slug, path and model with your own. Try the whole flow on a disposable repository before enabling a real one.

**Before you begin**

- **GitHub:** You need permission to register a GitHub App and to install it on the target repository, or someone who can approve the installation. Install only on repositories you trust.
- **VPS:** Have a Devbot checkout, Docker Engine and Compose, OpenSSL, working DNS and an existing HTTPS reverse proxy. Compose runs only the gateway; it does not manage TLS. Keep persistent disk space for SQLite.
- **LAN:** Have an authenticated OpenChamber **2.8.1** server on dedicated low-privilege Linux, a Devbot checkout to build the extension, Node 24/npm, Git, a trusted OpenCode provider, and the sandbox prerequisites in step 4. Use OpenSSH for private clones. Both hosts need synchronized clocks.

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
| Repository permissions | **Contents**, **Issues**, **Pull requests**: **Read & write**. **Metadata**: **Read-only** (implicit). Leave everything else at **No access**; no Workflows write, Actions write, Secrets, Administration, account or organization permissions. |
| Subscribe to events | **Issues** and **Issue comment**. A regular conversation comment on a PR is an **Issue comment**. Optional: **Pull request review** for submitted review bodies and **Pull request review comment** for inline comments. No **Pull request** lifecycle subscription is needed. |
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

### 4. LAN — prepare the clone, restricted agent and validator

1. Add the existing repo clone as an OpenChamber project. Use a normal full clone with exactly one `origin` pointing to the mapped GitHub repo. Run `git -C /mnt/opencode/DerauLabs/devbot rev-parse --show-toplevel` **in the OpenChamber service's filesystem** (inside its container if applicable). The canonical, absolute checkout path is the TOML `local` value; it must not be a symlink or overlap the private service data directory. OpenCode must see the same clone and worktree paths. Devbot updates Git refs and worktree metadata without switching the original clone's branch or rewriting its index or files. For a public HTTPS clone use `sshIdentity = "none"`; for a private clone [set up a read-only deploy key](#private-clones).
2. Enable OpenChamber authentication and limit it to trusted operators. Install the [restricted agent and policy sample](deploy/opencode.devbot.example.jsonc) in operator-owned [managed OpenCode V2 configuration](https://opencode.ai/docs/config#locations), e.g. `/etc/opencode/opencode.jsonc` on the LAN host. Merge it into any existing managed configuration, replace `provider-id` with your approved provider ID, and configure that provider's trusted endpoint and account on the LAN. Disable auto-approval. Do not fall back to `build` or let repository config broaden the restrictions.
3. Provision the trusted validator at `/usr/local/libexec/devbot-validate-node` in the worker's filesystem. With the [example wrapper](deploy/devbot-validate-node), prebuild and pin the trusted local image with GNU `timeout`, Node/npm and test dependencies; it runs `npm test` without network access or `npm install`. Give the service UID access only to its dedicated **rootless** Docker socket at `/run/user/<service-uid>/docker.sock`, or use an equivalent operator-provisioned sandbox. Never give it the host's root-equivalent Docker socket. Once configured, install the wrapper from the LAN Devbot checkout:

   ```sh
   sudo install -D -o root -g root -m 0755 deploy/devbot-validate-node /usr/local/libexec/devbot-validate-node
   ```

   The wrapper and its parent directories must be trusted and not symlinks. The validator receives only a disposable snapshot with no `.git` or inherited credentials; missing, failed or slow validation prevents publishing. Prefer operator-owned acceptance tests if repository-controlled tests aren't sufficient.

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
model = "openai/gpt-6.2-sol-ultrafast" # Example only; use a model available on your LAN server.
agent = "devbot-builder"
pollSeconds = 5
turnMinutes = 45

[repo.dParikesit.devbot]
remote = "dParikesit/devbot"
id = 123456789
installation = 12345678
instance = "openchamber"
label = "devbot"
local = "/mnt/opencode/DerauLabs/devbot"
worktreeRoot = "devbot"
sshIdentity = "none"
validator = "node"
# baseBranch = "staging"
# actors = ["dparikesit"]
```

- `remote` must match the table's owner/repo (case-insensitive); quote any TOML segment containing a dot, e.g. `[repo.example."service.dev"]`. Each repo maps to exactly one instance. The instance table name is the case-sensitive lowercase ID; no separate `id` field is needed in that table.
- `local` is the **LAN** path from step 4, not a VPS mount. `worktreeRoot` is a short lowercase bucket name, not a path (default `default`); actual worktrees are under `<service-data>/worktrees/<bucket>/`. Only `validator = "node"` and `agent = "devbot-builder"` are accepted.
- Leave `baseBranch` unset to use the **GitHub default branch**, not the LAN checkout's branch. Set it to an existing remote branch (e.g. `staging`) to override. Devbot pins the selected branch and resolved commit at intake; it does not retarget existing issues when settings change.
- `actors` optionally restricts who can trigger **any** Devbot action; it never grants GitHub access. A maintainer/admin must apply the label; replies and revisions require write access or higher. Omit `actors` to rely on those GitHub roles alone.
- `pollSeconds` controls how often the LAN worker checks the gateway (3–60, default 5); GitHub still sends events by webhook. `turnMinutes` is the worker's deadline for reconciling one dispatched turn (3–120, default 45, including downtime); it **does not abort** a running OpenChamber turn. Inspect the session locally if a turn times out.

Keep the TOML, App PEM and webhook secret private and readable by the gateway's mapped user (container UID `1000` by default; file-backed Compose secrets use host permissions). Don't loosen permissions to make mounts work. Do not copy the TOML to the LAN.

### 6. VPS — configure the existing HTTPS proxy and start the gateway

Point public DNS `A` (and `AAAA` only if the VPS serves IPv6) for `devbot.homelab.dparikesit.com` at the VPS. Configure that virtual host on your existing proxy with a trusted TLS certificate and renewal. Allow public TCP 443 to the proxy; use port 80 only if needed for redirects or certificate validation. Do not open port 8080 publicly.

For a proxy running on the VPS host, use the HTTP upstream `http://127.0.0.1:8080`. Compose publishes gateway port 8080 only to host loopback; `HOST=0.0.0.0` is the listener **inside** the container, not a host bind. Use Docker Engine 28 or later for loopback-only publishing; older versions can expose localhost-published ports to the same L2 network. For a proxy in a container, use the [same Docker network without a host port](#containerized-reverse-proxy).

Forward only these exact paths and methods, without redirects, path rewrites or added query strings:

| Method and path | Gateway request-body cap |
| --- | ---: |
| `GET /healthz` | No body needed |
| `POST /github/webhook` | 1,048,576 bytes |
| `POST /worker/v1/config` | 1,024 bytes |
| `POST /worker/v1/next` | 1,024 bytes |
| `POST /worker/v1/report` | 3,000,000 bytes |

If the proxy uses a single body cap, allow at least **3,000,000 bytes**. Preserve `X-Hub-Signature-256`, `X-GitHub-Delivery` and `X-GitHub-Event` and the **exact webhook body bytes**. The gateway checks the HMAC before parsing GitHub's JSON; don't decode and re-encode the body. Preserve `Authorization`, `X-Devbot-Instance` and `X-Devbot-Config` for worker requests. Do not log credentials or request bodies. If the LAN has a stable public egress IP, consider an ingress allowlist on the worker routes.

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

In OpenChamber **Settings → Extensions**, add the absolute path printed above as seen by the OpenChamber server. Approve the service, session control and transcript capabilities. The extension does not request permission to answer approval prompts or forms.

In the **Devbot** panel enter only:

| Panel field | Example |
| --- | --- |
| HTTPS gateway URL | `https://devbot.homelab.dparikesit.com` (origin only, no path prefix) |
| Instance ID | `openchamber` |
| Instance token | The value from step 5 |

Click **Verify and save**. This authenticates to the worker config endpoint and verifies the returned instance configuration; unlike `/healthz`, it checks the token. It does not exercise a Git fetch, validate or publish a PR. The token is masked and not returned to the panel; no LAN repo-mapping file, App secrets or deployment paths go in these fields. The worker runs without an open panel.

### 8. GitHub — smoke-test a label, reply and revision

1. In the disposable repo, open a small issue asking for a one-line docs change. To exercise clarification, explicitly ask Devbot to get your choice of wording before editing. As a **maintainer/admin** allowed by `actors`, apply the configured `devbot` label. Look for the queued/started comments and one OpenChamber session in a `devbot/issue-<number>` worktree branch.
2. If Devbot posts a clarification, copy its exact turn ID and post a new issue comment starting with `@my-devbot answer <turn-id> Use the wording "Devbot smoke test."`. Replace `my-devbot` and `<turn-id>`. Success means the same session resumes, validation passes, and Devbot links one open PR and closes the issue. Check the PR targets your chosen base. Review it normally; Devbot does not merge.
3. On the tracked PR's Conversation tab, post `@my-devbot revise Change the wording to "Devbot smoke test passed."` as a user with at least write access. Devbot should update the same PR and reuse the same session. You can also request a revision on the original issue, even if it is closed.

In the smoke test, verify that the session uses the intended model, `devbot-builder` and the managed policy on **start and continuation**. Commands must start the comment; the optional `[bot]` suffix is accepted. Edited comments, unrelated threads, bot events and stale turn IDs are ignored. `@my-devbot retry` retries only an exhausted publication of **the same validated changes**; it does not start a new turn.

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
- **Worktree or validation blocked:** check the repo is visible to the deployed UID at the exact path, the single `origin` and SSH key match, and the local Git configuration and validator are safe. For an undispatched `worktree-unavailable` issue, correct the setup and reapply the label if Devbot indicates no session was dispatched. Never delete the worktree or state to force a retry.
- **Turn timed out or waits for permission:** check the saved session locally. Devbot never approves permissions, and native forms/pages are not exposed to GitHub. Resolve or dismiss the wait locally, then request a revision when the session is idle. A timeout or interrupted dispatch can leave a local turn running; the worker will not blindly start or send it again.
- **Publication blocked:** inspect App permission, rulesets, availability and the PR/branch head. A missing, closed or merged PR isn't replaced, and an unexpected branch move stops publication. Use `retry` only when Devbot reports `publish-failed` and the cause is fixed.

## Upkeep, safety and upgrades

- The gateway loads TOML and secrets at startup. After an edit, use `docker compose -f deploy/compose.yaml up -d --force-recreate gateway` (include the proxy override if used). After rotating an instance token, save the new token in its panel. Run one gateway and one worker per instance ID, with one dispatched turn at a time per instance. A failed or stale config fetch pauses worker activity rather than starting work on an unverified route. Change the panel's gateway URL or instance ID only while idle; changing them does not transfer sessions.
- Keep the same Compose project name when replacing an older deployment so it reuses `gateway-data`. If retiring a previously bundled proxy, stop and remove **only** its old container at cutover; don't delete volumes or change live TOML and secrets for the proxy change. Back up SQLite with its online backup API or a consistent snapshot including WAL. Back up the private LAN service data and worktrees as well. Pause retains local data; **uninstall deletes service data, including its worktrees**.
- Routing, runtime and session bindings are pinned for in-flight work. Config changes can pause old issues; restore their original route to resume. Do not move the session, change its selected agent, or manually edit/stage/commit in the worktree while Devbot is active. The local branch remains rooted at its starting commit; the validated commits are on the remote bot branch. Resume/revise does not adopt sessions by title or recreate a missing PR.
- **Worktrees are not security sandboxes.** The VPS is a trusted routing administrator and sees candidate contents. Limit the LAN host's visible clones, data and providers. Same-UID code can read LAN credentials despite file permissions. `bootstrap-v1.json` holds the connection settings under `<service-data>` (mode `0600`); protect that directory, journal and backups. Only connect trusted repos and maintainers, and don't expose privileged CI secrets or artifacts to bot-branch code. The App never force-pushes or merges.
- **Migrating from JSON:** stop intake and workers, and back up SQLite (including WAL), LAN data and worktrees. Translate old gateway metadata and LAN mappings into repo tables, move runtime settings to the instance table, and provision new instance tokens and the current worktree/key/validator paths. Rebuild the gateway, forward the v1 routes, update the extension in place, then bootstrap the panel. Legacy `config.json` and the shared worker token are no longer used. A pre-version SQLite DB auto-upgrades only with no task rows or pending inbox/outbox; legacy active LAN journals also fail closed. Don't use a fresh DB to take over previously mapped issues. Resolve or retire them with the old version/operator, and use the new installation on untouched issues.

## Development and verification

From the checkout root, with Node 24, npm, Docker Compose, Git and OpenSSL:

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run check:extension
docker compose --env-file /dev/null -f deploy/compose.yaml config --quiet
sh -n deploy/devbot-validate-node
```

These checks need no production credentials and don't deploy anything. See [TESTING.md](TESTING.md) for results and the remaining live checks, and the [OpenChamber 2.8.1 service contract](https://github.com/openchamber/openchamber/blob/v2.8.1/packages/sdk/GUEST_SERVICES.md) for extension details.
