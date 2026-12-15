# Software Factory

Build and deploy websites by chatting.

You describe the site you want to the **Site Manager** in a chat app, or point it at a Figma design or an example website. It plans the work, builds the site in its own GitLab project, and opens a merge request with screenshots. A person reviews and merges the merge request, and merging deploys the site to AWS through GitLab CI/CD. Further changes work the same way: ask in the chat, approve the plan, review the merge request, merge.

## How it works

```
 chat ──▶ Site Manager ──▶ plan ──▶ you approve ──▶ builder ──▶ merge request ──▶ you merge ──▶ GitLab CI deploys to AWS
```

- **Sites:**
  - Each site lives in its own GitLab project in one group, created by a person beforehand.
  - Sites are built with [Astro](https://astro.build) and Tailwind CSS from [`templates/astro-site/`](templates/astro-site/).
  - They're hosted on Amazon S3 through an AWS CDK app in the site's `infra/` folder.
  - Features that need a server side, such as forms, logins, databases or payments, are added as AWS resources in that CDK app or through a third-party service.
- **New sites:** the Site Manager gathers requirements in the chat, or reads the Figma design. It summarizes the plan and builds after you reply "yes".
- **Changes:** with no open merge request, it shows a plan first and builds after approval. While the site's merge request is still open, small feedback goes straight onto it.
- **Merge request reviews:** ask for a review of any merge request the factory can access. It runs the project's CI and rates the risk low, medium or high, adding a security review for high-risk changes or on request. The result is posted as one comment on the merge request.
- **Status:** ask what's live, whether the last deploy passed, what merge requests are open, and who can merge.
- **Developers can change sites directly** with their own merge requests. The factory keeps those changes.
- **Quick fixes on a developer's merge request**, only when someone asks in the chat. The factory adds a commit to that merge request's branch and posts a comment explaining it.

### Agents and workflows

| | What it does |
| --- | --- |
| **Site Manager** (`agents/site-manager.ts`) | The chat agent. It talks to people, finds sites, gets approvals and starts the workflows. |
| **Site Planner** | Turns a request into a change plan, or flags requests a website can't do. |
| **Site Builder** | Writes the code in a work copy of the site, runs the checks and fixes visual defects from screenshots. |
| **MR Reviewer** and **Security Auditor** | Summarize and risk-rate merge requests, and review high-risk ones for security. |
| **Reference Viewer** | Opens an example website in a sandboxed browser and describes its look and motion. |
| Workflows (`workflows/`) | `create-site`, `update-site` (planned change), `iterate-site` (quick feedback on an open merge request), `review-merge-request`. |

All paths are under `src/mastra/`.

## Getting started

**You need:**
- Node (the version in `.node-version`).
- A GitLab group for the site projects.
- An AWS account for hosting.
- An Anthropic API key for each person; they add it themselves after signing in.

1. **Install:**
   ```shell
   npm install
   npx playwright install --only-shell chromium   # screenshots and example websites
   cp .env.example .env
   ```
2. **Create the factory's GitLab account:**
   - Make a service account and add it to the sites group with the **Developer** role.
   - Give it a personal access token with `api` and `write_repository` scopes.
   - Set `GITLAB_TOKEN` and `GITLAB_GROUP_ID` in `.env`.

   Don't use your own account: the factory refuses tokens that can merge.
3. **Set up GitLab sign-in:**
   - In the sites group, go to **Settings → Applications** and add an application:
     - redirect URI: `http://<address>:4000/factory/auth/callback`, one line per address people use
     - scope: `read_user`
     - confidential: yes
   - In `.env`, set:
     ```shell
     GITLAB_OAUTH_CLIENT_ID=...
     GITLAB_OAUTH_CLIENT_SECRET=...
     FACTORY_PUBLIC_URL=http://<address>:4000   # several on the same port: comma-separated
     FACTORY_SECRET=...                         # openssl rand -hex 32
     FACTORY_ADMIN_TOKEN=...                    # openssl rand -hex 32, the Studio password
     ```
4. **Run:**
   - `npm run dev` while working on the factory.
   - `npm run build` then `npm run start` otherwise.

   The log shows `Sign-in with GitLab: ON` and the addresses it listens on.
5. **Open the factory:** people open `http://<address>:4000` and sign in with GitLab. New users land on **Settings** to add their Anthropic API key, and a Figma token if they work from designs. Under **About you**, they can tell the Site Manager about themselves (role, the sites they look after, how they like answers, design tastes). It reads that in every chat of theirs but can't change it.

To try the factory alone on this machine, set `DISABLE_AUTH=true` instead of step 3. The chat app is then at `http://localhost:4000` with no sign-in, using `ANTHROPIC_API_KEY` and `FIGMA_TOKEN` from `.env`.

### Setting up a site

For each new site:

1. Create an empty project in the sites group.
2. Protect `main` and allow only Maintainers to merge.
3. Add the AWS CI/CD variables, marked **Protected** and **Masked**: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION`. You can set them once on the group instead.
4. Bootstrap the AWS account and region once with `npx cdk bootstrap`.
5. Ask the Site Manager to create the site in that project.

The [site template README](templates/astro-site/README.md) covers deploys, rollbacks and removing a site.

## Access and security

The factory runs two servers in one process:

| Server | Listens on | What it serves |
| --- | --- | --- |
| **Gateway** (`gateway/`) | Only the addresses in `FACTORY_PUBLIC_URL`, port 4000 | The chat app, GitLab sign-in, settings, and an allowlist of API calls |
| **Mastra** | `localhost` only, port 4111 | The agents, workflows and full API, plus Studio |

- **Only members get in.** Members of the sites group (Developer or above, set with `FACTORY_MIN_ACCESS_LEVEL`) can sign in. Removing someone from the group stops them signing in again.
- **The gateway forwards very little to Mastra:** chatting with the Site Manager, stopping a reply, and listing, reading or deleting your own conversations. Everything else is refused, and each person's conversations stay separate.
- **The gateway only listens on the configured addresses.** It looks them up at startup and skips any that aren't this machine's. Restart after Tailscale connects or the machine's IP changes.
- **Plain http is only encrypted over Tailscale.** On an office LAN or Wi-Fi it isn't, so prefer a Tailscale address for pasting API keys.
- **Keys:**
  - Each person's keys are tested before saving and stored encrypted (AES-256-GCM, in `~/.software-factory/user-keys.json`).
  - They're used only for that person's requests and never shown again in full.
- **Sessions** last 12 hours in an HttpOnly cookie. **Sign out** revokes the session on the server.
- **Example websites** open in a sandboxed browser whose traffic can only reach public addresses. Visits are limited to 90 seconds and 60 MB.
- **Builds are sandboxed:**
  - New npm libraries are installed by the factory, pinned exactly, with install scripts off.
  - A builder run stops when its estimated cost reaches `FACTORY_MAX_BUILD_COST`.

## For admins

- **Studio:** at `http://localhost:4111`, reachable from this machine only, with `FACTORY_ADMIN_TOKEN` as the password. Use it to look at traces, workflow runs and replies. Set `FACTORY_ADMIN_USER_ID=gitlab:<your id>` to have Studio chats use your own stored keys.
- **Feedback review:** at `http://localhost:4111/factory-admin/feedback`.
  - Lists the thumbs up and down people gave replies, with the conversation around each.
  - Mark each one reviewed or not applicable, with a note.
  - Keys: `j`/`k` move, `r` reviewed, `n` not applicable, `u` needs review.
- **Models:** the models people can pick are defined in `src/mastra/factory/models.ts`.
  - Claude models run with the person's own key.
  - Local [Ollama](https://ollama.com) models (`LOCAL_MODEL_LIST`) only handle the chat. They're offered while Ollama has them pulled, and building and reviews still use Claude. Each can show a disclaimer in the chat.
- **CI for sites:**
  - Branch pipelines don't run on every push. They run when the factory reviews a merge request, or with **Build → Pipelines → Run pipeline**.
  - Merges to `main` run one deploy job: `astro check`, then `cdk deploy`.
  - To require checks before merging, turn on **Settings → Merge requests → Pipelines must succeed**.
- **Other settings** are in [`.env.example`](.env.example):
  - `FACTORY_CI_TIMEOUT_MINUTES`
  - `FACTORY_VISUAL_CHECK`
  - `FACTORY_MAX_BUILD_COST`
  - `FACTORY_WORKDIR`
  - `FACTORY_DATA_DIR`
  - `OLLAMA_BASE_URL`

## Development

```shell
npm run dev         # factory and chat app, rebuilt on change
npm test            # unit tests (vitest)
npm run typecheck   # factory and chat app
```

| Path | What it is |
| --- | --- |
| `src/mastra/agents/`, `workflows/`, `tools/` | The agents, workflows and the Site Manager's tools |
| `src/mastra/factory/` | Plans, building and checks, screenshots, reviews, models and cost limits |
| `src/mastra/integrations/` | GitLab and Figma clients, and the proxy that keeps the browser on public addresses |
| `src/mastra/auth/`, `gateway/` | Sign-in, sessions, the key store, and the network-facing gateway |
| `src/mastra/admin/` | The feedback review page |
| `ui/` | The chat app (React), built to `ui/dist` |
| `templates/astro-site/` | The starter for every site: Astro + Tailwind, the CDK app, CI and `AGENTS.md` |
| `docs/software-factory-plan.md` | The original design and decisions |

The project is built with [Mastra](https://mastra.ai). Its APIs change quickly, so read [`AGENTS.md`](AGENTS.md) before changing agent or workflow code. Storage is local: libSQL (`mastra.db`) for conversations and DuckDB (`mastra.duckdb`) for traces.

The project started from Mastra's starter template. Its general-purpose `agent` (with workspace, web search and schedules) and the Ollama `localAgent` are still registered and available in Studio, but they're not part of the factory.
