# software-factory

Welcome to your new [Mastra](https://mastra.ai) project! We're excited to see what you build.

This starter provides you with a general-purpose Mastra agent that can research current information, manage multi-step tasks, work with local files, run approved shell commands, and create recurring schedules.

## Features

- A local `workspace/` for files and command execution (created under `src/mastra/public/workspace/` when running `mastra dev`)
- Approval gates for file changes, deletions, and shell commands
- Conversation memory, generated thread titles, and task tracking
- Built-in web search and direct web page fetching
- Recurring schedules that persist across restarts
- Local libSQL storage and DuckDB observability, with optional Turso storage
- A bundled Mastra skill that helps coding agents use current Mastra APIs

## Get started

Set your `ANTHROPIC_API_KEY` in `.env` or in your environment, then run:

```shell
npm run dev
```

Open [http://localhost:4111](http://localhost:4111) in your browser to access [Mastra Studio](https://mastra.ai/docs/studio/overview).

Select **Agent** in Mastra Studio and try one of these prompts:

- `Get the weather forecast for Austin this weekend.`
- `Create a landing page for a Japanese sakura festival.`
- `Check the SPCX stock price now, then check it every minute.`

## Local models with Ollama

Agents can run on local [Ollama](https://ollama.com) models instead of a hosted provider. Use the `ollama()` helper from `src/mastra/ollama.ts` as the agent's model:

```ts
import { ollama } from '../ollama';

export const localAgent = new Agent({
  id: 'local-agent',
  name: 'Local Agent',
  instructions: '...',
  model: ollama('qwen3:8b'),
});
```

Start Ollama (`ollama serve` or the Ollama app) and pull the model (`ollama pull qwen3:8b`). If any registered agent uses an Ollama model, startup fails with a clear message when Ollama isn't running or the model isn't pulled. Set `OLLAMA_BASE_URL` if Ollama isn't at `http://localhost:11434/v1`.

Pick a model that supports tool calling if the agent uses tools. Provider-native tools such as `webSearchTool` don't work with Ollama models.

The agent asks for approval before it changes files or runs commands. When it creates a schedule, it returns an ID that you can use to pause the schedule.

## Software factory

This project is being built into a software factory for websites: chat with an agent in Studio to create and change sites, reviewed as GitLab merge requests and deployed by GitLab CI/CD. See [`docs/software-factory-plan.md`](docs/software-factory-plan.md).

| Path | What it is |
| --- | --- |
| `templates/astro-site/` | Starter for every site repo: Astro + Tailwind site, AWS CDK app (S3 website), `scripts/deploy.sh`, `.gitlab-ci.yml`, `AGENTS.md` |
| `src/mastra/schemas/` | Schemas for the `.factory/` state in site repos, design tokens, Figma design specs and change plans |
| `src/mastra/integrations/` | Read-only GitLab and Figma clients |
| `src/mastra/config.ts` | Factory configuration from `.env` (see `.env.example`) |
| `src/mastra/auth/` | Sign-in with GitLab, sessions, the settings page and the encrypted key store |
| `src/mastra/gateway/` | The network-facing gateway: chat app, sign-in pages and the API allowlist |
| `ui/` | The Site Manager chat app (React), built to `ui/dist` |

### Sharing the factory with your team

The factory runs as two servers in one process; `npm run dev` and `npm run start` start both:

| Server | Listens on | What it is |
| --- | --- | --- |
| **Gateway** | only the addresses in `FACTORY_PUBLIC_URL` (e.g. LAN IP and Tailscale name, port 4000) | The Site Manager chat app, GitLab sign-in, settings, and a small allowlist of API calls |
| **Mastra** | `localhost` only (port 4111) | The agents, workflows and full API, plus Studio in development |

Only the gateway is reachable from the network. It forwards just these calls to Mastra:
- chatting with the Site Manager, and stopping a reply
- listing, reading and deleting your own Site Manager conversations

Everything else (other agents, workflows, tools, logs, traces, Studio) is refused. Mastra also checks the session the gateway forwards, and keeps each person's conversations separate.

Setup:

1. In the sites group in GitLab, go to **Settings → Applications** and add an application:
   - redirect URI `http://<this-machine>:4000/factory/auth/callback` (one line per address, if people use several)
   - scope `read_user`
   - confidential
2. In `.env`, set:
   ```shell
   GITLAB_OAUTH_CLIENT_ID=...          # from the GitLab application
   GITLAB_OAUTH_CLIENT_SECRET=...
   FACTORY_PUBLIC_URL=http://<this-machine>:4000   # several, same port: comma-separated (e.g. LAN IP and Tailscale name)
   FACTORY_SECRET=...                  # openssl rand -hex 32
   ```
3. `npm run build` then `npm run start` (or `npm run dev` while working on the factory). Check the log says `Sign-in with GitLab: ON`.
4. People open `http://<this-machine>:4000` and sign in with GitLab. Only members of the sites group (Developer or above, `FACTORY_MIN_ACCESS_LEVEL`) get in. New users land on **Settings** to add their Anthropic API key, and a Figma token if they work from designs.

Each person's keys are tested before saving and stored encrypted (AES-256-GCM, `~/.software-factory/user-keys.json`, readable only by this user). They're only used for that person's requests and never shown again in full. Sessions last 12 hours and live in an HttpOnly cookie. **Sign out** revokes the session on the server. Removing someone from the GitLab group stops them signing in again.

**Studio for admins.** Studio is on `http://localhost:4111`, reachable from this machine only. With sign-in on, it has its own login: set `FACTORY_ADMIN_TOKEN` in `.env` (`openssl rand -hex 32`) and enter it as the password on Studio's sign-in screen. Use it to review traces, feedback on replies, and workflow runs, in development and production builds alike. Set `FACTORY_ADMIN_USER_ID=gitlab:<your id>` if chats you run from Studio should use your own stored API keys. Without `FACTORY_ADMIN_TOKEN`, Studio stays locked.

**Merge request reviews and CI.** Site pipelines don't run on every push to a branch. Ask the Site Manager to review a merge request (any GitLab MR the factory's account can access, with Developer access to run CI): it runs the project's CI on the latest commit (or reuses a run already done on it), summarizes the changes with one overall low/medium/high risk (infrastructure, pipeline and deployment changes are always high), adds a security review when the merge request is high risk (or when you ask for a security review), and posts it all as one comment on the MR. Merges to `main` run one deploy job that runs `astro check` and then deploys. People can also run the checks by hand with Build → Pipelines → Run pipeline on the branch. To require checks before merging, turn on Settings → Merge requests → "Pipelines must succeed". Existing sites keep their old `.gitlab-ci.yml` (checks on every MR push) until it's updated from `templates/astro-site/.gitlab-ci.yml` through a merge request; the review still runs their CI. `FACTORY_CI_TIMEOUT_MINUTES` (default 20) sets how long a review waits for CI.

**Libraries.** Plans can add npm libraries when one is the better tool (GSAP for scroll animations, a carousel, Lottie). The plan lists them, and after approval the factory installs the latest version, pinned exactly, outside the builder's sandbox. It commits `package.json` and `package-lock.json` before the builder runs. Install scripts never run (`--ignore-scripts`, also for `npm ci`). Adding a library isn't an infrastructure change; the merge request review rates new libraries medium risk. Quick iterations can't add libraries.

**Screenshots and example websites.** The factory uses a headless browser (Playwright's Chromium). Install it once on the factory machine with `npx playwright install --only-shell chromium`.
- After the checks pass, the factory can take screenshots of the affected pages at desktop and mobile width, straight from the build (offline: every outside request is blocked). The builder looks at them and fixes clear visual defects (one round), and the screenshots go into the merge request. This always happens for a new site. For changes it happens only for large visual changes (the plan decides: new pages, redesigned sections, layout or token overhauls, new animations) or when someone asks; small changes and quick iterations skip it. Without the browser, runs continue without screenshots. `FACTORY_VISUAL_CHECK=false` turns this off.
- Cost: the builder and the chat use prompt caching, so each agent step re-reads the earlier conversation (instructions, design renders, files) at about a tenth of the input price. A new site's builder gets at most 20 design renders, only those of the pages being built. Images an agent opens that are over 2000px a side or 3.5 MB come back as a size note instead of pixels (Claude rejects them once a conversation has more than 20 images). The builder stops when a run's estimated spending reaches `FACTORY_MAX_BUILD_COST`; nothing is pushed then. Agents may use `.tmp/` in a work copy as scratch space; it's never committed.
- When someone points to another website as an example ("animations like example.com"), the Site Manager opens it with `view_reference_site` and describes its look and motion: screenshots after loading and while scrolling, plus the animation libraries it uses. The browser's traffic goes through a proxy that only connects to public addresses, so a page can't reach this machine or the office network. WebSockets, service workers and downloads are off, and each visit is limited to 90 seconds and 60 MB. The description goes into the requirements; the factory builds something similar, never a copy.

**Feedback review for admins.** With `FACTORY_ADMIN_TOKEN` set, `http://localhost:4111/factory-admin/feedback` (this machine only) lists the thumbs up/down people gave replies. Filter by positive or negative and by status (needs review, reviewed, not applicable), read the whole conversation around each rated reply (with tool calls and the model that wrote it), and mark each one with a note. Keys: `j`/`k` to move, `r` reviewed, `n` not applicable, `u` needs review. Statuses and notes are stored in `feedback-triage.json` next to the key store; "reviewed" and "not applicable" also mark the feedback reviewed in Studio.

Sign-in is required by default: startup fails if any of the settings above are missing. To run locally without sign-in (single-user mode), set `DISABLE_AUTH=true` in `.env`. Then both servers stay on `localhost`. The chat app is at `http://localhost:4000` and Studio at `http://localhost:4111`, with no sign-in, and the keys come from `ANTHROPIC_API_KEY` and `FIGMA_TOKEN` in `.env`.

### Checks

```shell
npm test            # factory unit tests (vitest)
npm run typecheck   # TypeScript (factory and chat app)
```

Use the Node version in `.node-version`. In `templates/astro-site/`, `npm run check`, `npm run build` and `npm run synth` check the site template.

## Workspace safety

The local filesystem tools stay inside the `workspace/` directory, which resolves relative to the server's working directory (`src/mastra/public/workspace/` during `mastra dev`). Shell commands start in that directory, but `LocalSandbox` does not provide operating-system isolation by default. Review command approvals carefully, and do not expose this template through an unauthenticated public server.

## Storage

The default `file:./mastra.db` database stores agent memory, tasks, and schedules locally. To use Turso, set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` in `.env`.

Recurring schedules continue to use model tokens until you pause them. Ask the agent to pause a schedule with the ID returned by `start_schedule`.

## Making it yours

- Edit `src/mastra/agents/agent.ts` to change the model, instructions, memory, workspace, or approval policy.
- Edit `src/mastra/tools/` to customize scheduling.
- Edit `src/mastra/index.ts` to change storage and observability.
- Add files or reusable skills under `src/mastra/public/workspace/` for the agent to use during `mastra dev`.

## Learn more

To learn more about Mastra, visit our [documentation](https://mastra.ai/docs/). If you're new to AI agents, check out our [YouTube videos](https://youtube.com/@mastra-ai). You can also join our [Discord](https://discord.gg/mastra-ai) community to get help and share your projects.

## Deploy to the Mastra platform

The [Mastra platform](https://projects.mastra.ai) provides two products for deploying and managing AI applications built with the Mastra framework. Learn more in the [Mastra platform documentation](https://mastra.ai/docs/mastra-platform/overview).
