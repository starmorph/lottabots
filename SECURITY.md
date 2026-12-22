# Reporting a security issue

Report a vulnerability in this template privately to [security@render.com](mailto:security@render.com). Include the affected commit, the sign-in mode, the impact and minimal steps using a disposable installation. Remove customer data, credentials, cookies, invitation links and command output from examples. Please keep security reports out of public issues and pull requests.

For an incident on a self-hosted installation, contact the team that operates it first. Only that team has access to its accounts, logs and deployment.

## If a credential is exposed

- Revoke an unused invitation in **Team setup → Teammates**. If it has been redeemed, revoke the member's access using the [offboarding procedure](docs/install.md#operations).
- Treat a lost personal sign-in key as compromised. Contact the operator to revoke access. A new invitation creates a separate account.
- Revoke an exposed provider or Render key with its issuer. Check recent runs, active sandboxes and service logs. Reconcile uncertain actions before starting another run.
- If the setup code leaks before installation, restrict access to the site and replace the code on the private team service. Check whether an owner account already exists before continuing.

Keep the database administrator URL on the private team service. The web service and Workflow share one workspace-scoped Render API key by default. If either service is compromised, rotate the key for both. Keep their database logins separate. Never enter administrator credentials in bot conversations or attach them to a sandbox. Review the [installation guide](docs/install.md) for deployment boundaries and recovery steps.
