# Install LottaBots on Render

[← Back to LottaBots](../README.md)

For a new installation, use the Render Dashboard and the browser wizard. No terminal, shared login server or Google OAuth app is required. Each team runs its own services. Tasks stay disabled until you configure the Workflow and enable execution.

[Deploy](#1-deploy-a-private-copy) · [Claim the installation](#2-create-the-owner-account) · [Invite teammates](#3-invite-teammates) · [Connect a provider](#4-connect-your-model-provider) · [Enable replies](#5-enable-tasks) · [Troubleshooting](#troubleshooting)

Screenshots use a fictional team and simulated provider responses. Your model list depends on your accounts.

## What runs in your account

The default Blueprint costs about **$63.00 per month** in fixed resources if left running for a full month. The estimate uses [Render list prices](https://render.com/pricing) checked on December 18, 2026. Confirm your workspace's current prices before applying the plan.

| Resource in Oregon | Monthly estimate |
| --- | ---: |
| Web app, 1 CPU and 2 GB RAM | $25.00 |
| Private team service, Starter | $7.00 |
| Private OpenBao service, Starter | $7.00 |
| OpenBao disk, 1 GB × $0.25 | $0.25 |
| Deployment disk, 1 GB × $0.25 | $0.25 |
| Postgres 18, 0.5 CPU and 1 GB RAM | $19.00 |
| Postgres storage, 15 GB × $0.30 | $4.50 |
| **Fixed resources** | **$63.00** |

Add your workspace plan, applicable bandwidth, build and storage usage, Workflow runs, sandboxes and model calls. The app has no team-wide spending cap. Disabling execution stops new tasks while fixed resources continue to incur charges.

## Render API key permissions

The web app and Workflow share **one Render API key**. Use a dedicated workspace because the key can manage other Workflows and sandboxes in that workspace.

1. Open [Create API key](https://dashboard.render.com/u/settings?add-api-key=) in **Account Settings → API Keys**. Name the key `LottaBots` and select the workspace where you’ll deploy.
2. Click **Clear all** on the new key and select the recommended permissions below. Under **Services**, set **Web and private services, static sites, background workers, and cron jobs** to **Read** for automatic environment detection. Leave **Environment variables and secret files** off.
3. Click **Generate API key** and save it in a password manager. Render shows the full key once.

| Render permission | Access | What it enables |
| --- | --- | --- |
| Services | Read | Read service configuration across the workspace. The Blueprint puts the web app and Workflow in the same environment, so setup can use the web app’s environment to generate the Workflow subject. |
| Workflows | Read & write | Find this installation’s Workflow and release new versions |
| Workflow secrets | Read & write | Verify the linked Workflow and save its settings and provider credentials |
| Run workflow tasks | Run | Start and cancel bot tasks |
| Sandbox lifecycle and snapshots | Read & write | Create, inspect and terminate bot sandboxes and manage groups |
| Sandbox execution and file transfer | Execute | Run commands and move files |
| Manage sandbox credentials | Write | Add, edit and delete bot credentials. You can leave this off if you don’t use that feature. |

**Already have a key for this installation?** Open [API Keys](https://dashboard.render.com/u/settings#api-keys), select the key’s [permissions](https://render.com/docs/api-keys) (for example, **Restricted**) and add **Services → Read**. Leave its other permissions unchanged. Click **Save changes** and reload **Team settings → Model providers**. No redeploy is needed. If you prefer to keep this permission off, paste the environment link during provider setup.

## 1. Deploy a private copy

[Deploy to Render](https://render.com/deploy-template/api/github/start?template_repo=render-bots) starts the GitHub copy flow. Choose a private repository you control. Alternatively, [create a copy on GitHub](https://github.com/render-examples/render-bots/generate), then select **New → Blueprint** in the Render Dashboard and connect your copy's [render.yaml](../render.yaml).

The Blueprint keeps the original `render-bots` resource names so existing installations can use the same setup instructions. Look for those names in the Render Dashboard.

Use a workspace with access to Workflows and Sandboxes and no existing resources named `render-bots`, `render-bots-team`, `render-bots-vault`, `render-bots-db`, `render-bots-app` or `render-bots-tasks`. Use a new database. Leave private networking available between the Workflow and Postgres. [Network-isolated environments restrict Workflow connections](https://render.com/docs/workflows#faq).

Before applying, check that the plan **creates** a project, a database, two private services, a Workflow and a web service. Keep the names in the Blueprint. Automatic resource renaming can break the Workflow's database and writer references. Stop if the plan would adopt or modify existing resources.

Enter the [Render key](#render-api-key-permissions) once in **render-bots-tasks → `RENDER_API_KEY`** during Blueprint creation. Keep the key out of Git and chat. You’ll choose a model provider in the app after deployment.

> [!IMPORTANT]
> If a **Sync** page shows no input for the key, pause before applying. A link to a preplanned sync can skip the initial Dashboard form. For a fresh install use **New → Blueprint**, or supply the key when approving the plan through your deployment tool. If the Workflow already exists, [recover the partial install](#recover-a-partial-install).

The web service and Workflow share the key and its permissions. To use separate keys, replace just the web service’s `RENDER_API_KEY` entry in your copy of `render.yaml` with the following block. Render will prompt for the second key on a new install.

```yaml
- key: RENDER_API_KEY
  sync: false
```

The names in this guide are Blueprint defaults. If you rename a resource, update every matching Blueprint reference. The app uses the assigned web URL, private service address and Workflow slug.

Render may add a suffix to the requested Postgres database name. The Blueprint sets `BOTS_DATABASE_NAME` on both the web service and Workflow from the [allocated database name](https://render.com/docs/blueprint-spec). Keep this reference when customizing the Blueprint.

The Blueprint generates separate database credentials. Only the private team service receives the database administrator URL. The web service uses the restricted runtime login. The Workflow uses a separate writer login over [Render's private network](https://render.com/docs/private-network). Leave external database access disabled. Keep the private service running for startup checks and invitations.

## 2. Create the owner account

You’ll use three different credentials during setup.

| Credential | Where it goes | What it does |
| --- | --- | --- |
| Render API key | Blueprint, once on the Workflow | Lets the installation manage its Workflow and sandboxes. |
| Setup code | First screen of the web app | Lets you claim the new installation as its owner. |
| Personal sign-in key | Your password manager | Signs you back into your own Hub after a restart or sign-out. Each teammate gets their own key. |

![Set up your team with the setup code, team name and owner’s name, or skip team setup.](media/claim.png)

1. Open **render-bots-team → Environment** in the Dashboard. Copy the generated `SETUP_CODE`. Treat it as an administrator credential.
2. Visit the HTTPS URL for **render-bots-app**. Enter the code and your name, then continue. The app looks up the workspace using the linked Workflow. If the lookup fails, paste the ID starting with `tea-` from the top of **Workspace Settings** in Render. Enter a team name or choose **Skip team setup** to start on your own.
3. Save your personal sign-in key in a password manager. Select **Create team** or **Create account** to initialize Postgres, install schema 20, create the limited database roles and register your account as the owner.
4. Provider setup opens after you create the team. If you skipped team setup, you’ll go straight to your personal Bot Hub. Expand **Team settings** in the sidebar and select **Model providers** when you’re ready. Use **Edit team name** to change the default name, **My team**.

Loading the site does not initialize anything. The setup code only works on a fresh installation. If setup is interrupted, try signing in with the saved key. Have an administrator inspect any partially created roles and schema before further action. Never reset an existing database to reopen setup.

The Blueprint checks `/setup-health` during both stages. The response includes `setup: true` while the wizard is available. The runtime reports success at `/healthz` only after it has acquired the coordinator lock, reconciled state and started the frontend.

## 3. Invite teammates

![Team invitations with a labeled pending link and a Revoke button.](media/invite.png)

This step is optional. To try the first bot yourself, [connect a provider](#4-connect-your-model-provider) now and invite people later.

Expand **Team settings → Teammates** and select **Invite teammate**. Give the link a label and select **Create link**. Copy it immediately and send it privately. Anyone with the link can redeem it once within seven days. Revoke unused links under **Pending invitations**.

Each recipient opens their link, enters their name, saves a new personal key and selects **Accept invitation**. Opening a link alone does not consume it. A signed-in recipient can use another browser profile. The database stores digests of keys and pending links. Your teammates don't need Render Dashboard access or your provider credentials.

## 4. Connect your model provider

As the owner, expand **Team settings → Model providers** in the sidebar and choose your first provider. You can bookmark `/?setup=providers`. Choose **Skip for now** to explore the Hub or invite teammates before enabling replies.

![The first provider screen lists OpenAI, Anthropic, OpenRouter and Gemini.](media/install.png)

| If you have… | Start here |
| --- | --- |
| An OpenAI project service account or access to an Anthropic admin | [Set up workload identity](#workload-identity-for-openai-and-anthropic) |
| An Anthropic API key | [Set the key on the Workflow in Render](#using-a-key-in-the-render-dashboard) |
| A Gemini or OpenRouter API key | [Save the key and choose a model in Bot Hub](#shared-tools-for-gemini-and-openrouter) |
| A connected provider and want another one | [Add a provider](#connect-another-provider) |

If the web service pins `MODEL_PROVIDER` or the installation predates guided setup, manage the default in Render. Update the private team service before the web app when upgrading.

### Workload identity for OpenAI and Anthropic

[Workload identity](https://render.com/docs/oidc) lets your Workflow request short-lived credentials. You need Render Pro or higher and access to the provider’s security settings.

1. Choose **OpenAI** or **Anthropic**. Copy **Subject**, **Issuer URL** and **Audience** from this installation. Check that the Workflow and web app share the suggested environment. Each Render workspace has its own issuer. Avoid wildcards in the subject.
2. Create the trust rule with your provider.
   - **OpenAI** — In [OpenAI Security](https://platform.openai.com/settings/organization/security/workload-identity-provider), create a workload identity provider with the issuer and audience. Add a mapping for your project service account. Match the `sub` claim to the complete **Subject** value.
   - **Anthropic** — Ask an admin to create a [Developer service account](https://platform.claude.com/settings/service-accounts), add the issuer and paste **Subject** into the federation rule’s **Subject pattern** field in the [Claude Console](https://platform.claude.com/settings/workload-identity-federation).
3. Return to Bot Hub and select **Find the IDs**. Enter the IDs from the rule and account you just configured.
4. Select **Review changes** and confirm with **Connect OpenAI** or **Connect Anthropic**. Render supplies the rotating token file and releases the linked Workflow at the app’s current revision.
5. The app follows the build and checks the connection automatically. This short Workflow run can incur compute charges. It sends no model prompt and starts no sandbox. If the provider rejects the mapping, compare the reported subject with the subject in your provider’s rule.

#### Where to find the two OpenAI IDs

Open [Workload Identity Providers](https://platform.openai.com/settings/organization/security/workload-identity-provider).

- **Identity provider ID** — Copy **Provider ID** from your provider’s row.
- **Service account user ID** — Click the provider name and then the mapping name. Click the ⓘ next to **Service account** and copy **User ID**. You can also select the service account in [People](https://platform.openai.com/settings/organization/people/members).

<p align="center"><img src="media/openai-ids.png" width="510" alt="OpenAI setup showing separate fields for the identity provider ID and service account user ID."></p>

<details>
<summary>The app asks for an environment link</summary>

Check [Services → Read](#render-api-key-permissions) on your Render key and reload the page. To choose the environment manually, open the linked Workflow in Render. Click **← Environment** above the Workflow name in the left sidebar and paste the full URL into **Environment link**. The app extracts the ID and remembers it in this tab. The **Environment** option under **Manage** opens variables. Choose **Use the default environment** only for a Workflow outside a project.

</details>

### Using a key in the Render Dashboard

- **Anthropic** — Choose **Use an API key in Render**. On the linked Workflow’s **Environment** page, save `ANTHROPIC_AUTH_MODE=api-key` and `ANTHROPIC_API_KEY`. For your first provider, return to Bot Hub and select **Release and check connection**. If bots are already enabled, release the Workflow in Render and select **Check connection** in Bot Hub.
- **Gemini or OpenRouter** — You can use a Workflow variable if you haven’t saved a [team key](#shared-tools-for-gemini-and-openrouter). Expand **Use a Workflow environment variable**. Open the linked Environment page, save `GEMINI_API_KEY` or `OPENROUTER_API_KEY` and release the Workflow. Return to Bot Hub and select **Find models with an existing key**.
- **OpenAI** — Use [workload identity](#workload-identity-for-openai-and-anthropic).

Keep Anthropic API keys in Render. The web service still has a Render workspace key with permission to manage Workflow secrets. Restrict its scope and access to your installation.

The guided release sets the Workflow’s `MODEL_PROVIDER` to the saved team default. It sets `RENDER_WORKSPACE_ID` if missing and stops on a workspace mismatch. For a manual release, set those two variables yourself before releasing.

For workload identity, the web service forwards the submitted IDs to Render over HTTPS. It does not save them to the app database or return stored credentials to the browser. The app updates individual Workflow variables. If a save fails, some values may already have changed. Check **render-bots-tasks → Environment** in the Render Dashboard. If a release is uncertain or the web service restarted, check the Workflow’s release history before requesting another release. Progress tracking lasts for the current web process.

### Connect another provider

You can keep OpenAI as the team default and use Claude for individual bots. Each provider has its own credentials and model list.

1. Open **Team settings → Model providers → Add provider** and choose **Anthropic**.
2. For workload identity, follow the guide above. For an API key, set `ANTHROPIC_AUTH_MODE=api-key` and `ANTHROPIC_API_KEY` on the Workflow in Render. Keep `MODEL_PROVIDER`, the global auth mode and your OpenAI credentials unchanged. Save and release the Workflow in Render.
3. If the credentials are already on a released Workflow, expand **Already configured in Render?** and select **Check connection**. Once verified, choose **View models** to inspect the list.
4. Choose **Anthropic** and a Claude model in **Bot settings → AI model** for one bot, or **Settings → AI defaults** for your Hub. Other teammates keep their defaults.

![Another example with Gemini as the team default and OpenRouter’s model list expanded.](media/providers.png)

Use **Refresh** beside a provider to check for new models. For Gemini and OpenRouter, open **View models → Add a model** to add another one.

If your Render key cannot edit Workflow secrets or create versions, configure and release the Workflow in Render. Then use **Already configured in Render? → Check connection** for OpenAI or Anthropic, or **Find models with an existing key** for Gemini or OpenRouter. Automatic releases require the standard GitHub Blueprint, the matching repository and build commands, and automatic Workflow deploys turned off.

#### Workflow configuration

The web service signs its HTTPS address for each run. The Workflow verifies that address before sending updates. New Blueprint installations need no `RELAY_URL`. Existing Workflow overrides (`RELAY_URL` or `PUBLIC_URL`) still take precedence. Keep them during upgrades until both services are updated and previous runs have finished. The [manual setup](../MANUAL.md) still requires a callback address.

| `MODEL_PROVIDER` | Workflow credentials | Model override | Requirements |
| --- | --- | --- | --- |
| `openai` | `OPENAI_IDENTITY_PROVIDER_ID`, `OPENAI_SERVICE_ACCOUNT_ID` | `OPENAI_MODEL` | Workload identity only. Set up trust for the Workflow service account. |
| `anthropic` | `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_MODE=api-key`, or workload identity | `ANTHROPIC_MODEL` | For workload identity use the federation settings below. |
| `gemini` | `GEMINI_API_KEY` | `GEMINI_MODEL` | Use the team API key or the Workflow variable, then test a model. |
| `openrouter` | `OPENROUTER_API_KEY` | `OPENROUTER_MODEL` | Use the team API key or the Workflow variable. Testing pins one upstream route. |

For Anthropic workload identity, use `ANTHROPIC_AUTH_MODE=workload-identity`, `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID` and `ANTHROPIC_WORKSPACE_ID`. The app sets the auth mode for you. Remove federation settings in the Dashboard before switching to an API key. For multiple providers use provider-specific modes such as `ANTHROPIC_AUTH_MODE` and configure each provider on the Workflow.

#### Model discovery

The connection check asks the Workflow to list models using the connected account. Discovery returns public model IDs. A listing does not guarantee billing access or support for every tool. OpenAI and Anthropic show text model candidates. Gemini and OpenRouter require a separate model test.

The picker shows up to 12 general-purpose models per provider. It filters known specialist names, groups dated snapshots with their aliases and uses provider creation dates where available. For Gemini, it uses version order as an approximation. A shorter list does not change saved defaults or bot overrides.

If the list is unavailable, check your provider permissions and verify the connection again. After setup, use **Change default** to choose a model from a connected provider. Personal and per-bot overrides stay in place.

Open **Team settings → Model providers** and click **Refresh** next to the provider. This starts one short Workflow run. Guided installations save the verified list across restarts. Select **View models** to review the same shortlist shown in Bot settings. The team default and running tasks stay unchanged. Older installations need an updated Workflow release for discovery.

### Shared tools for Gemini and OpenRouter

LottaBots automatically sets up [OpenBao](#private-vault), a private vault in your Render workspace. You don’t need a separate account. Your teammates can use the provider without seeing its API key.

1. Choose **Gemini** or **OpenRouter** under **Team settings → Model providers**. Under **Add a team API key**, follow the link to get a key from the provider. Paste it in the labeled field. Keep it out of chat.
2. Select **Save, release and find models** on the first connection or **Save and find models** if bots are enabled. Checking access sends no model prompt. If you already saved a key, choose **Find models with the current key** or **Find models with an existing key**.

> [!IMPORTANT]
> Saving replaces the previous team key immediately, even if a model test fails. The Workflow uses the saved key ahead of any Workflow variable. [How the vault protects your key](#private-vault)

<p align="center"><img src="media/team-key.png" width="510" alt="Gemini setup with the encrypted key field, link to Google AI Studio and first release button."></p>

#### Choose a model

You’ll see up to 12 candidates at a time. When the list is longer, search by publisher or model name. A provider listing is only a starting point. The test checks tool calls, image handling and structured arguments using synthetic data.

| What you see | What to do | Model charges |
| --- | --- | --- |
| **Test and connect** | Select it to test a new model and add it if it passes. | Up to three billable requests |
| **Verified** | Select **Connect** to [reuse a recent result](#reuse-a-model-test). | No model prompt |
| **Connected** | Choose the model in **Bot settings → AI model**. | Normal usage when you send a message |
| **Expired** or **Retest** | Review the cost and run a fresh test if you still need the model. | Up to three billable requests |

| New test | Reuse a verified test |
| --- | --- |
| ![An untested OpenRouter model with Test and connect selected.](media/model-test.png) | ![A verified OpenRouter model with the expiry date and Connect button.](media/verified.png) |

**If a test fails**, your saved key stays in the vault. Pick another model or choose **Test again**. An incomplete test, including a token limit, leaves tool support unknown. No paid test runs automatically. The test uses no bot data, starts no sandbox and executes no real tools. Workflow compute charges can still apply.

OpenRouter uses one upstream provider for all three calls and subsequent tasks. The test prefers the model publisher’s standard route when available. If OpenRouter rejects that route, try another model.

For your first model, [finish setup](#5-enable-tasks). Later, use **View models → Add a model** to check another model. **Refresh** lists models without running a paid model test. Web search for these providers requires `BRAVE_SEARCH_API_KEY` on the web service.

#### Reuse a model test

A successful Gemini or OpenRouter test produces a signed result valid for 30 days from the original test. Retest before it expires to keep starting new tasks with that model. Listing models checks the saved results and the eight most recent connection runs for the current Workflow task. Results from the CLI can appear here too. Only an owner can connect a model to the team. Connecting uses a short Workflow run, does not extend the expiry date and never starts a paid model test automatically.

Reuse requires the same workspace, Workflow, provider key, model, tool definitions and test protocol. OpenRouter also has to offer the same route. If a check fails or an older result lacks a signature, a new test requires explicit confirmation. A key change can invalidate a result even when the new key belongs to the same account.

#### Optional deployment-wide catalog

These steps apply only to installations that explicitly set `MODEL_TOOL_PROFILE=shared-v1`. The default installation stores successful checks in Postgres and requires no catalog file.

If **Model providers** shows **Requires setup on the web service**, open the provider and select **How to enable Gemini** or **How to enable OpenRouter**. The app checks whether the deployment has a tested model for that provider. A fresh Blueprint has none. You can start with OpenAI or Anthropic while the deployer sets this up.

1. The deployer collects passing live results for model tools, media replay, search, computer and coding, plus integration results for recovery and isolation. Each result must match the provider, model, intensity and, for OpenRouter, the upstream route. [Review the required evidence format](../src/providers/qualification.ts). Include a model with default intensity for the initial team default.
2. Run `npm run models:catalog -- manifest.json catalog.json` in the repository to build the catalog from those results. The command validates evidence you supply. Refresh the results within 30 days. **Shared mode applies to every provider**, so include the models your team already uses before switching.
3. Select **Open web service → Environment** in the dialog. Add `catalog.json` under **Secret Files** and set `MODEL_CATALOG_FILE` to its path. Set `MODEL_TOOL_PROFILE` to `shared-v1` and add `BRAVE_SEARCH_API_KEY` for search. Redeploy the web service.
4. Reopen **Team settings → Model providers**. Once the model is available, use the Workflow’s **Environment** link to save the provider key in Render. The [key instructions](#using-a-key-in-the-render-dashboard) explain how to release and check the connection.

## 5. Enable tasks

<details>
<summary>Optional operator checks that incur model charges</summary>

A ready release confirms task registration. Verify your provider and the Workflow’s access to sandbox group credentials separately. For an optional provider check, run `verify-model-tools` with no arguments on `render-bots-tasks` in the Render Dashboard and look for `ok: true`. To check Claude Sonnet 5.5 computer tools even when another provider is the default, pass `["claude-sonnet-5-5"]` as the input to the same task. Either check makes a billable model request.

For a separate Claude Sonnet 5.5 keyboard check, run `diagnose-computer-protocol` with `["desktop-input"]`. This makes one billable model request for a simulated browser address bar. The result reports whether the model requested a URL paste followed by a separate Return keypress. The check starts no sandbox and executes no desktop actions.

</details>

Choose your **Team default** model. Review the usage charges and select **Finish setup**. This saves the model in Postgres and lets everyone on the team run bots immediately. No Blueprint edit or redeploy is needed.

![Choose the team default and review usage charges before finishing setup.](media/enable-tasks.png)

Review the draft in your starter bot and send it when you’re ready. You can invite people later from **Team settings → Teammates**.

To update workload identity, use the settings button beside a connected provider. Finish or cancel outstanding work and stop active sandboxes first. The app pauses bots during the update and brings them back online after verification. If the update fails, inspect the release in Render and verify the default provider again before finishing setup.

The supplied Blueprint uses `EXECUTION_ENABLED=owner` on the web service. New installations start with tasks off. Older copies with fixed environment settings need the updated private service and web app, plus a one-time sync of the new Blueprint to use owner controls. Keep one coordinator, the deployment disk and the separate bridge secret. Prewarming and routines start disabled. Start with one small task. Check the reply and persisted command output, record the sandbox ID, stop the sandbox and verify termination in Render. Reconcile ambiguous creates, dispatches and commands before another attempt.

The default uses Postgres file storage. The Blueprint provisions OpenBao for encrypted bot secrets and team provider keys. Persistent OAuth credentials, project drives and optional connectors may require additional configuration or provider access. Never supply model credentials or Render administration keys to a bot.

## Optional OIDC or manual installation

The browser wizard and invitation links use personal keys. OIDC is a separate, administrator-provisioned mode. For OIDC or an existing manually provisioned team, use the [manual installation guide](../MANUAL.md) before deploying. Changing sign-in modes does not link existing accounts.

## Operations

### Private vault

OpenBao is the private vault that LottaBots sets up in your Render workspace. It stores team API keys for Gemini and OpenRouter and encrypts bot secrets.

When you save a team API key, your browser encrypts it with a one-time public key from the authenticated app and sends it over HTTPS. The app decrypts it in memory and writes it to OpenBao over pinned TLS. The Workflow retrieves the key to call the provider. This protects the request body across internal HTTP hops. You still need to trust the served JavaScript, the app runtime, the Workflow and their administrators. Protect both services and restrict Render administration access.

The Blueprint creates a private OpenBao service and a 1 GB Raft disk. It generates the static seal seed, AppRole secrets and separate TLS bootstrap secrets. The vault generates a fresh TLS key at boot. Each client verifies the certificate’s public key against its own authenticated pin before sending credentials over TLS. The web role can encrypt and decrypt bot secrets and write provider keys. The Workflow role can read only the Gemini and OpenRouter entries. Provider keys are separate from bot secrets and never supplied to sandbox guests.

Preserve the vault disk, seal seed and AppRole secrets across upgrades. Back up the disk and seal material separately. Losing either can make secrets unrecoverable. This is a single-node vault. During an outage, operations that need stored credentials can fail. The Blueprint initializes policies on an empty disk only. Do not attach an existing vault disk to a new installation. When upgrading an earlier template without a vault, sync the Blueprint and release the updated Workflow and web service before entering a key.

### Runtime and member access

The coordinator wakes on committed changes and scheduled deadlines. It also checks one idle workspace every five seconds in rotation to catch missed signals. Postgres membership notifications trigger fresh access checks. No separate message broker is required.

If you put a proxy in front of the app, allow unbuffered server-sent events on `/api/bots/<id>/progress`. Open tabs use this stream to refresh conversations, team access and task settings. They reconcile with the server on reconnect.

To offboard a member, revoke collaboration first and then access to their personal workspace. Use a trusted maintenance shell with `TENANCY_ADMIN_DATABASE_URL` set. Use the member’s `user.id` and `workspaceId` from their signed-in `/api/auth/session` response or the corresponding rows in `tenant_users` and `tenant_workspaces`. For external maintenance, restrict the database allowlist to the operator IP, use `sslmode=verify-full` and remove access when finished.

```sh
node scripts/tenancy.ts revoke-company --schema bots_private --user-id "$USER_ID" --workspace-id "$WORKSPACE_ID"
node scripts/tenancy.ts revoke --schema bots_private --user-id "$USER_ID" --workspace-id "$WORKSPACE_ID"
```

Check active work and reconcile any remaining sandbox IDs. Sessions are held in memory and disappear on restart.

### Lost or exposed sign-in keys

There is no self-service key reset. The database stores a digest, so an operator cannot retrieve the original key.

- **Member** — Check your password manager first. If the key is lost or exposed, have the operator revoke access using the steps above. The owner can invite you again. The new key opens a separate workspace. Preserve the old data if you need to recover it.
- **Owner** — Preserve any trusted signed-in session and contact the deployment operator. Back up the database before maintenance. A teammate invitation cannot transfer ownership. The setup code cannot reclaim an existing installation. Avoid resetting the database or deleting the sole owner to regain access.

### Upgrade an installation

**Already claimed the installation on an earlier version?** Keep the existing `RENDER_WORKSPACE_ID` and `MODEL_PROVIDER` on both services. The guided wizard records these choices only for new owner accounts. Update the private service before deploying the web service.

**Upgrading from two Render keys?** The new Blueprint takes the web service’s key from the Workflow. Before syncing, either keep your existing web `RENDER_API_KEY` entry to retain separate keys or verify the Workflow key has the permissions [listed above](#render-api-key-permissions). Retire the old web key only after checking that no other service uses it and the new deployment works.

1. Record the current web, team service and Workflow revisions. Review the changes in your own repository, including database migrations, credentials and any changes to the sandbox image contract. Back up Postgres and verify a restore in isolation.
2. Finish or cancel active work and stop bot sandboxes. Check the Dashboard for runs whose status is uncertain. Plan for a brief web interruption and fresh sign-ins. Keep users out of the Hub during maintenance.
3. Automatic deploys are off in the supplied Blueprint. Review any Blueprint sync before approving it. Preserve the deployment disk, database, generated credentials and single coordinator. For schema changes, stop the coordinator and follow that release's migration instructions before starting incompatible code.
4. Deploy the private team service and web app from the selected revision. Wait for `/healthz`, sign in and release the matching Workflow in Render. Open **Team settings → Model providers** and refresh the connected providers. Run a small test before inviting more people. Check that the sandbox terminates when stopped.
5. If verification fails, pause tasks and inspect the failing service. Restore previous revisions only when compatible with the database and Workflow contracts. Test recovery against an isolated copy before restoring production.

### Recover a partial install

If **Create web service** fails with `environment variable not found` and **render-bots-tasks** already exists, keep the current Blueprint, database and private service.

1. Open **render-bots-tasks → Environment** in the Render Dashboard. Check that `RENDER_API_KEY` is set. Add the [workspace key](#render-api-key-permissions) if missing and save. [Render only prompts for manual inputs when creating a resource](https://render.com/docs/blueprint-spec).
2. Check the revision you’re syncing. The guided Blueprint needs only the key. If you’re staying on an older revision that still references `RENDER_WORKSPACE_ID` and `MODEL_PROVIDER`, set both on the Workflow now. Use the ID from **Workspace Settings** and one of `anthropic`, `openai`, `gemini` or `openrouter`.
3. Review a new sync plan for the **same Blueprint**. Confirm it keeps the existing resources and creates the missing web service. If switching to guided setup, deploy the matching private service revision before claiming the owner account.

### Troubleshooting

| Symptom | First check |
| --- | --- |
| The plan says the Workflow depends on a missing database or private service | Check for automatic suffixes. Plan again with the original names in an empty workspace. Confirm the plan creates the project, database, both private services, Workflow and web app before applying. |
| Setup loads but `/healthz` fails | Before the owner claims the installation, check `/setup-health`. After the claim, inspect the private service and web logs for database role, migration or ownership errors. |
| Workspace detection or Workflow release fails | Check the [key permissions](#render-api-key-permissions), especially Workflows and Workflow secrets. Confirm the Workflow slug, repository, build commands and shared bridge secret match the Blueprint. Keep automatic Workflow deploys off. |
| A run cannot persist results | Check same-region private networking, `RESULT_PRIVATE_HOST` and writer provisioning. Keep the database closed to public traffic. |
| Desktop startup fails after upgrading a custom image | Rebuild the image with the new runtime and CLI pins. Replace any snapshot based on the old image before running more tasks. |

### Remove a test installation

Stop active work and check sandbox termination in Render. Export data you need to keep. In the Dashboard, identify resources by their project and IDs, then remove only the test installation's Workflow, web service and disk, both private services, vault disk and database. Check for remaining billable resources and revoke dedicated test credentials. Removing the GitHub repository alone leaves infrastructure running.

## Development and release

Run `npm run check` with Node 24 and PostgreSQL 15+ tools available. By default the tests use an isolated loopback database under `.data` on port 55439. Stop it with `npm run db:stop`. Validate the infrastructure with `render blueprints validate render.yaml`.

To measure idle database work, point `TEST_DATABASE_URL` at a disposable loopback Postgres database and run `node scripts/benchmark-idle.ts 24 96`. The benchmark creates synthetic workspaces and counts coordinator commits for 30 seconds after warmup at each size.

Local tests do not establish hosted readiness, real identity provider compatibility or billable sandbox cleanup. Verify these in a separate workspace before rolling out an upgrade to your team.
