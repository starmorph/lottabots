# Manual installation

Use this path for administrator-provisioned accounts, including [OIDC sign-in](#optional-oidc-sign-in). For the browser wizard and invitation links, follow the [guided installation](docs/install.md) instead. Manual installations manage providers and task activation in Render.

## Prepare a private Blueprint

Review the [workspace requirements and Render key permissions](docs/install.md#render-api-key-permissions). Edit your copy of [render.yaml](render.yaml) before deploying.

1. Remove the entire `render-bots-team` service. Keep the private vault and its disk.
2. On the web service, remove `TEAM_DATABASE_HOST`, `TEAM_SERVICE`, `TEAM_SECRET`, `RUNTIME_PASSWORD` and `GUIDED_TEAM_SETUP`. Set `BOTS_SETUP` to `'true'` and change `EXECUTION_ENABLED` from `'owner'` to `'false'`. Keep `MULTI_USER` set to `'true'`.
3. On the Workflow, remove `RESULT_PRIVATE_HOST` and `WRITER_PASSWORD`.
4. On both services, remove `BOTS_DATABASE_NAME`. Set the same `RENDER_WORKSPACE_ID` and `MODEL_PROVIDER` on both. Use a provider from the [Workflow configuration table](docs/install.md#workflow-configuration). For OIDC, configure the [sign-in variables](#optional-oidc-sign-in) before starting the full app.
5. Deploy the Blueprint and note the web service’s HTTPS origin. Manual setup serves a read-only landing page.

## Initialize the database

Use a fresh database and a clean local checkout with Node 24. The database starts with external connections denied. Temporarily allow your administrator IP using the narrowest applicable CIDR. Keep the final allowlist in your installation's Blueprint to avoid overwriting it on sync.

Supply `TENANCY_ADMIN_DATABASE_URL` to your maintenance shell through a secret manager. Use the external Postgres URL with `?sslmode=verify-full` and no other query parameters. Never set this variable on the web service or Workflow.

```sh
npm ci --include=dev
node scripts/team.ts init
```

This explicit operation creates restricted roles, installs tenant schema 20 with forced row security and provisions the result and journal functions. It writes two new role URLs to the local, Git-ignored file `.data/team.env` with owner-only permissions. Never upload that file. Existing roles, schema or credentials stop initialization.

For OIDC, skip the local account commands and follow the OIDC section below before enabling sign-in. For local accounts, run once per member, including yourself. Choose the company name before you add the first person.

```sh
export TEAM_NAME="Example Company"
node scripts/team.ts add "Alex"
node scripts/team.ts add "Sam"
unset TENANCY_ADMIN_DATABASE_URL
```

Save the printed user and workspace IDs for account administration. Each run creates a new account even if the display name already exists. The command prints the path of a local file containing the member's random sign-in key. Deliver only that key to the intended person through a password manager. It is a reusable credential. Keep the plaintext files protected and remove them after secure handoff. The database stores a digest. There is no shared admin password, email service, or web signup.

If initialization or account creation fails, inspect the database and local files before taking further action. A command may have completed some steps. Do not retry an uncertain account creation or regenerate passwords for existing roles.

## Connect the services

Set each service's additional environment variables in the Dashboard. Do not share the database owner URL between services.

| Service | Variable | Value |
| --- | --- | --- |
| Web | `DATABASE_URL` | Use the `bots_runtime` login from the generated file with the database's internal hostname and port. Use the internal connection settings provided by Render for that endpoint. |
| Workflow | `RESULT_DATABASE_URL` | The generated `bots_writer` external URL with `sslmode=verify-full` |
| Workflow | `RELAY_URL` | The actual HTTPS web origin, without a path or trailing slash |

Allow only the verified outbound IP ranges for the Workflow and any temporary administrator access on the database's external endpoint. Remove the administrator IP when finished. Do not open access to the internet. Release the Workflow explicitly and verify that its tasks register.

In the web service section of your copy's `render.yaml`, set `BOTS_SETUP` to `'false'` and change `healthCheckPath` to `/healthz` in the same revision. Keep execution disabled. Sync your Blueprint and deploy the web service. Confirm the new release responds successfully at `/healthz`.

Open the URL in two separate browser profiles, sign in with different accounts and confirm the private workspaces are distinct. Share a test bot with the company. Confirm the second member sees the shared bot and cannot access the owner's private files or chats.

## Optional OIDC sign-in

Choose this mode **before provisioning members** if you already use an identity provider. Set `TEAM_KEYS` to `'false'` and set `OIDC_ISSUER` and `OIDC_CLIENT_ID` on the web service. Register the exact callback `https://<your-host>/api/auth/callback`. For confidential clients set `OIDC_CLIENT_SECRET` on the web service. The provider must advertise authorization code flow, S256 PKCE, RS256 and either `none` for a public client or `client_secret_basic` for a confidential client.

Use the maintenance shell with the administrator credential to enroll each verified issuer and subject. Use the IDs returned by the first command in the second.

```sh
node scripts/tenancy.ts provision --schema bots_private --issuer "$OIDC_ISSUER" --subject "$VERIFIED_SUBJECT" --name "Alex"
node scripts/tenancy.ts assign-company --schema bots_private --user-id "$USER_ID" --workspace-id "$WORKSPACE_ID" --company-id team --company-name "$TEAM_NAME"
```

Membership is explicit. Matching email domains do not create accounts. Changing the sign-in mode does not link existing accounts.

## Enable replies

Configure the [provider credentials on the Workflow](docs/install.md#workflow-configuration) and release it. For the simplest manual setup, start with Anthropic or OpenAI. Gemini and OpenRouter need [qualified models](docs/install.md#optional-deployment-wide-catalog) when the guided owner controls are unavailable.

Once sign-in and isolation checks pass, set `EXECUTION_ENABLED` to `'true'` on the web service in your Blueprint. Sync and deploy the web service. Every member can now incur model, Workflow and sandbox charges. Send a short message, check the reply and verify that the sandbox terminates when stopped.
