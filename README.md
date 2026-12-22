<h1 align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/lottabots.png">
    <img src="docs/media/lottabots.svg" alt="LottaBots. A private AI workspace for your team" width="100%">
  </picture>
</h1>

<p align="center">
  <strong><a href="#deploy-on-render">Deploy on Render</a></strong> &nbsp; · &nbsp;
  <a href="#take-a-tour">Take a tour</a> &nbsp; · &nbsp;
  <a href="#choose-a-model-provider">Model providers</a> &nbsp; · &nbsp;
  <a href="docs/install.md">Installation guide</a>
</p>

LottaBots gives each teammate a private Bot Hub. Create bots with their own instructions, tools and files, then share individual bots with coworkers. Each bot runs tasks in its own [Render Sandbox](https://render.com/docs/sandboxes).

Connect **OpenAI, Anthropic, Gemini and OpenRouter** in the same workspace. Choose a default for the team and give individual bots a different model when they need one.

![A conversation in Personal, with Team settings in the sidebar and the bot’s model and activity on the right.](docs/media/workspace.png)

## Deploy on Render

The default Blueprint costs about [**$63 per month in fixed infrastructure**](docs/install.md#what-runs-in-your-account) in Oregon, plus usage and any workspace subscription. You’ll need GitHub, a Render workspace with Workflows and Sandboxes, and access to one model provider.

1. **[Create one Render API key](docs/install.md#render-api-key-permissions)** for the workspace. Include **Services → Read** so setup can find the environment for you.
2. **Deploy a private copy.** Enter the key once as `RENDER_API_KEY` on `render-bots-tasks`. If you don’t see the field, [start from New → Blueprint](docs/install.md#1-deploy-a-private-copy) before syncing.

   [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy-template/api/github/start?template_repo=render-bots)

3. **[Create your account](docs/install.md#2-create-the-owner-account).** Copy `SETUP_CODE` from **render-bots-team → Environment** in Render. Open **render-bots-app**, enter the code and save your personal sign-in key. Choose **Skip team setup** if you’re starting solo.
4. **[Connect one provider](#choose-a-model-provider).** Open **Team settings → Model providers** in the Bot Hub sidebar. You can leave setup and come back here at any time.
5. **Choose the team default** and select **Finish setup**. This lets everyone on the team run bots and incur charges. Review the first draft message and send it when you’re ready.

<details>
<summary>Preview the setup screens</summary>

**Pick your first provider.** You can add others later.

![Team settings shows four provider choices and Skip for now.](docs/media/install.png)

**Choose a default.** Review the usage notice before enabling replies for the whole team.

![Team default selection with Finish setup and Do this later.](docs/media/enable-tasks.png)

</details>

[Full installation guide](docs/install.md) · [Use your own identity provider for sign-in](MANUAL.md) · [Stop charges](docs/install.md#remove-a-test-installation)

## Choose a model provider

| Provider | How to connect |
| --- | --- |
| OpenAI | [Link a project service account](docs/install.md#workload-identity-for-openai-and-anthropic) with workload identity. |
| Anthropic | Use [workload identity](docs/install.md#workload-identity-for-openai-and-anthropic) or [set an API key in Render](docs/install.md#using-a-key-in-the-render-dashboard). |
| Gemini | [Save a team key](docs/install.md#shared-tools-for-gemini-and-openrouter) and test a model. |
| OpenRouter | [Save a team key](docs/install.md#shared-tools-for-gemini-and-openrouter) and test a model. Bots use the provider route that passed. |

The Blueprint sets up a [private vault](docs/install.md#private-vault) for Gemini and OpenRouter. Your browser encrypts the key before sending it. The app briefly decrypts it to store it in the vault. Teammates can use the provider without seeing its key.

To use **multiple models**, open **Team settings → Model providers**. Choose **Add provider** to connect more providers, then **View models** to see the choices for each one. **Refresh** checks the list without changing the team default.

![Gemini is the team default. OpenRouter is also connected and its model list is expanded.](docs/media/providers.png)

For Gemini and OpenRouter, **Test and connect** can send up to three billable model requests. **Verified** means you can select **Connect** to [reuse a recent test](docs/install.md#reuse-a-model-test) without a new model prompt. **Connected** models are ready to use in Bot settings.

## Take a tour

The [interactive tour](docs/tour.html#setup) starts with account setup and walks through connecting your first model, enabling replies and sharing a bot. Open it in a browser from your local copy. It works offline.

Once you’ve [enabled replies](docs/install.md#5-enable-tasks), try a task you repeat every week. Ask **Personal** to draft a release note from your engineering notes. When you like the result, turn the instructions into a bot your coworkers can use.

<details>
<summary><strong>1. Build a release editor</strong> · Start with a template and give it a brief</summary>

Choose **New bot → Public Comms**, name your bot **Release editor** and try these instructions.

> Turn engineering notes into a short update for customers. Lead with the change they’ll notice first. Keep exact product names and flag any claim that needs confirmation.
>
> Always show me a draft before publishing.

![The new bot form with the Release editor name and instructions filled in.](docs/media/build.png)

</details>

<details>
<summary><strong>2. Give the editor its own model</strong> · Keep the team default for everyone else</summary>

Open **Configure model and tools → AI model**. Keep **Use hub default** or choose a connected provider and model for Release editor. Other bots keep their settings.

![The AI model tab for a new bot shows separate provider and model choices.](docs/media/models.png)

</details>

<details>
<summary><strong>3. Decide what the editor can do</strong> · Choose tools and permissions</summary>

Open **Tools &amp; access**. If the editor needs to read a changelog, enable **Work with files**. Leave browser access and shell commands off unless the task needs them. Use **Permissions** to control which actions need approval. Select **Create bot**.

![File access is enabled. Document tools, browsing, computer use and commands are unchecked.](docs/media/tools.png)

</details>

<details>
<summary><strong>4. Bring in a teammate</strong> · Invite a coworker and share the bot</summary>

Expand **Team settings → Teammates** in the sidebar. Select **Invite teammate**, label the link and choose **Create link**. Copy it immediately and send it privately. Anyone with the link can use it once within seven days. The recipient chooses a display name and saves their own sign-in key.

![Team invitations showing a pending invitation and the option to revoke it.](docs/media/invite.png)

Inviting someone gives them a separate Hub. To share the editor, open **Bot settings → Access &amp; collaboration**. The bot owner can see shared conversations with that bot. Personal chats stay private.

</details>

<details>
<summary><strong>5. Pick up the conversation on your phone</strong> · Use the same Hub in a mobile browser</summary>

<p align="center"><img src="docs/media/phone.png" width="310" alt="The same release-note conversation on a phone, with the shorter draft and a follow-up message field."></p>

</details>

Screenshots show the app with fictional accounts, a sample conversation and simulated provider responses. Available models vary by account.

## How it runs

| Component | Responsibility |
| --- | --- |
| Web app | Serves the Hub, checks membership and coordinates tasks. |
| Private team service | Initializes a fresh database and manages invitations. Only this service gets the database administrator URL. |
| Private OpenBao service | Encrypts bot secrets and stores team provider keys on its own persistent disk. |
| Postgres | Stores accounts, conversations, files and task results. |
| Workflow | Calls the model and coordinates the agent’s work in its sandbox. |
| Sandbox | Gives each bot an isolated computer for tasks, commands and desktop tools. |

The default setup uses personal keys. Teammates need neither a Render account nor a Google OAuth app. If your organization already uses an identity provider, choose [administrator-provisioned OIDC](MANUAL.md) before creating accounts.

[Recover access](docs/install.md#lost-or-exposed-sign-in-keys) · [Upgrades](docs/install.md#upgrade-an-installation) · [Troubleshooting](docs/install.md#troubleshooting) · [Operations and backups](docs/install.md#operations) · [Development and testing](docs/install.md#development-and-release)
