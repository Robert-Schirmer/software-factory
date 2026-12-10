# Software Factory Plan

Create and iterate on websites by chatting with an agent in Mastra Studio. Figma is an optional design input. Code is reviewed as GitLab merge requests, and **merging to `main` deploys the site to AWS through GitLab CI**.

## Decisions so far

| Area | Decision |
| --- | --- |
| Websites | Any kind of website. Pages are static by default; server-side features (forms, logins, databases, payments) are added as AWS resources in the site's CDK app or through third-party services, as infrastructure changes |
| Entry point | Chatting with the Site Manager agent in Mastra Studio is the only way the factory changes a site. No issue triggers, polling, schedules or webhooks |
| Design input | Optional. A site can be created and changed from a chat description, from Figma, or both. Figma is accessed with a personal access token through the Figma REST API, only when a chat triggers it |
| Site stack | Astro + Tailwind, built to static HTML/CSS |
| Code and review | gitlab.com (Free), accessed with a personal access token of a GitLab service account that has the Developer role in the sites group; one repository per site; humans review and merge MRs. Developers can also change a site with their own MRs, without the factory |
| Deploy | **GitLab CI/CD deploys**: automatically on merge to `main`, or by clicking a button in GitLab. It runs the repo's own deploy script with the commit SHA. The factory never deploys, never merges, and has no AWS credentials |
| Infrastructure | **All deploy code lives in each site repo**: an AWS CDK app for the infrastructure, the deploy script, and the `.gitlab-ci.yml` that wires them together. To start, each site is a basic **S3 static website** (no CloudFront). All sites share one AWS account |
| GitLab setup | **A human creates each site's GitLab project** before the factory builds it, and adds the AWS credentials as CI/CD variables. **Protected `main` is the only gate**: no required approvals or other merge rules |
| Hosting | The factory and Studio run on one machine on the local network |
| Models | Claude for the chat agent, planning, coding and visual review. Local Ollama models are optional for cheap side tasks, not for code generation |

## Core ideas

1. **Studio chat is the only way the factory acts.** The user talks to the **Site Manager** agent in Studio. It understands the request, asks questions, gets approval for a plan, and runs workflows that produce a merge request. The factory never acts on a site unless someone asked for it in chat.
2. **GitLab is the gate.** The factory's output is always an MR. A human merges it into protected `main`, and the merge deploys it. Review, CI and deploy all happen in GitLab, the same way for factory and developer changes.
3. **Each site repo is self-contained.** It holds the site code, its CDK infrastructure, its deploy script and its CI/CD pipeline. Deploying needs nothing but GitLab: a merge or a button click. The factory isn't needed to develop or deploy a site.
4. **The code on `main` is the source of truth.** The factory always starts from the current `main`, never regenerates from scratch, and treats anything a developer merged as intended.
5. **Figma is an input, not the source of truth.** Figma, when linked, is a reference the agent compares against. When the site and Figma differ, **the agent asks the user** what to do.

## Interaction model

### Create a site
**Before the chat**, a human creates the site's project in GitLab (see "GitLab setup per site").

The user starts a chat: "Create a site for Acme Dental in `factory-sites/acme-dental`".

1. The agent checks the project: it exists, the factory's token can push branches to it, `main` is protected, and it's empty apart from the initial README. If anything is off, it says what to fix in GitLab.
2. The agent asks for what it needs: purpose, audience, pages, content, brand (colors, fonts, logo), and tone. It also asks whether there's a Figma design. Content and images can be pasted or uploaded into the chat.
3. **Without Figma:** the agent writes a design brief (`.factory/brief.md`), and the planner derives design tokens and a sitemap from it.
   **With Figma:** the agent takes the file URL, extracts the design, and links the file to the site.
4. The agent presents the plan (pages, sections, look and feel) with `submit_plan` for approval, then runs `create-site`.
5. The agent replies with the MR link and screenshots of the pages. The MR contains the whole site: template, pages, CDK app, deploy script and CI pipeline. When someone merges it, GitLab CI creates the S3 bucket and deploys the site.

### Iterate on a site
The user says what they want: "On Acme, change the hero headline and add an FAQ page".

1. The agent loads the site from `main` and reports any changes merged outside the factory since its last change (see "Changes made outside the factory").
2. **If Figma is linked, the agent checks for discrepancies** between the site and the current Figma file (see below). If it finds any, it lists them and asks the user what to do with each, using `ask_user`.
3. The agent proposes a scoped change plan (files and pages affected) for approval, then runs `update-site`. The plan is saved on the server (`change-plans.json` in the factory data dir, per person, kept a week); the agent passes only its `planId`, so the builder gets exactly the approved plan.
4. The agent replies with the MR link. While the MR is open, the user can keep giving feedback in the chat; each approved change is added to the same MR as new commits.

Server-side features, such as logins, databases or a form backend, are planned as infrastructure changes: AWS resources in the site's CDK app, or a third-party service.

### Use Figma in a change, optionally
- **Link Figma to an existing site:** "Use this Figma file for Acme". The first discrepancy check usually finds a lot, and the agent asks whether to adopt the Figma design fully or piece by piece.
- **One-off reference:** "Make the pricing section look like this frame `<figma node URL>`". The frame is used for this change only, without linking the whole file.
- **Unlink Figma:** "Stop using Figma for Acme". Discrepancy checks stop.

### Review, status and rollback
- **Status:** "What's the status of Acme?" The agent reports:
  - open MRs: the factory's and developers'
  - pipelines
  - the live commit and last deployment, from GitLab's `production` environment
  - whether the last deploy failed
- **Iterate on an open MR (fast):** once a factory MR is open, including a new site's first MR, feedback in the chat ("make the headline shorter") skips planning and approval. The `iterate-site` workflow has the builder apply it directly. It runs the fast checks (type check and build) and pushes a commit to the same MR, with a one-line "Update N" in its description. The agent replies in one line. Infrastructure, hosting or dependency requests still go through a plan and approval. The factory doesn't read or answer GitLab comments; feedback comes through chat.
- **Fix a failed deploy:** if the deploy pipeline on `main` failed, the agent shows the failing job's log and can propose a fix as a normal change, which becomes a new MR.
- **Roll back:** "Roll Acme back to before the FAQ change". The agent identifies the merged MRs to undo, confirms, and opens a **revert MR**. Merging it deploys the previous state. For emergencies, a maintainer can also re-run an earlier deployment from GitLab's **Environments** page, outside the factory.

## Deployment (GitLab CI/CD)

Everything needed to deploy a site lives in its repo, and GitLab CI/CD runs it:

```
site repo
├── src/ …                  Astro site
├── infra/                  AWS CDK app (TypeScript): S3 bucket with static website hosting
├── scripts/deploy.sh       deploy script: <sha> → build, cdk deploy (creates bucket, uploads site)
└── .gitlab-ci.yml          checks on branches when asked; deploy on main (automatic) or by button (manual)
```

| Pipeline | Jobs | When |
| --- | --- | --- |
| **Branch checks** | `astro check`, `astro build`, `npm run test` (if the site has tests), `cdk synth` (catches infrastructure errors before merge). No AWS credentials, never deploys | **Not on every push** (to limit CI use). When someone asks the Site Manager to review the merge request (the review starts them and reports the result), or **Build → Pipelines → Run pipeline** on the branch |
| **Main pipeline** | One `deploy` job: `astro check`, then `scripts/deploy.sh $CI_COMMIT_SHA` (builds and `cdk deploy`, which synthesizes first). Any failure stops it before anything goes live | Automatically on every merge to `main` |
| **Manual deploy** | Same as the main pipeline | **Build → Pipelines → Run pipeline** on `main` in GitLab: one click, no merge needed. For example, after fixing AWS-side settings, or to retry a failed deploy (a failed `deploy` job also has a **Retry** button) |
| **Redeploy an earlier version** | The `deploy` job of an earlier pipeline | **Operate → Environments → production → Re-deploy** next to any earlier deployment. One click, used for emergency rollback |

### Basic S3 website (template default)

The template's CDK stack (`sf-site-<slug>`) contains:
- **An S3 bucket with static website hosting**: index document `index.html`, error document `404.html`, Block Public Access turned off for this bucket only, and a bucket policy allowing public read of objects. This is what makes it reachable at the S3 website endpoint, `http://<bucket>.s3-website-<region>.amazonaws.com`.
- **A `BucketDeployment`** that uploads the Astro build output (`dist/`) to the bucket and deletes files that are no longer in the build.
- **Stack outputs:** bucket name and website URL.
- Bucket name and tags derived from the slug. Deleting the stack deletes everything in it, including the bucket (emptied first) and the functions' log groups, so a site can be removed cleanly with `cdk destroy` or by deleting the stack.

How `scripts/deploy.sh <sha>` works:
1. Check that the checked-out commit is `<sha>`, then `npm ci` and `npm run build` (Astro → `dist/`).
2. `npx cdk deploy sf-site-<slug> --require-approval never`. The first run creates the bucket and website configuration, later runs update them, and every run uploads the new build.
3. Print the website URL from the stack outputs; the CI job reports it as the `production` environment URL.

**Limits of the basic setup**, all of which can be added later in the CDK app without changing the pipeline:
- HTTP only, because S3 website endpoints don't serve HTTPS.
- No custom domain or CDN.
- The bucket is public-read.

Adding CloudFront in front of the bucket (with HTTPS, a custom domain and a private bucket) is the natural next step for production sites.

- The `deploy` job uses a GitLab **environment** called `production`, so GitLab records every deployment: commit, time, who merged, and the job log. That's how the factory and people see what's live. The Environments page also has GitLab's built-in re-deploy for rolling back in an emergency.
- **AWS credentials are added in GitLab by a human**, as CI/CD variables (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION`), on the group or on each project. Mark them **protected**, so only pipelines on protected `main` get them and MR pipelines can't, and **masked**, so they're hidden in job logs. The factory never sees them.
- Only one deploy per site runs at a time (`resource_group: production`), so quick successive merges deploy in order.
- **CDK bootstrap:** the shared AWS account and region need a one-time `cdk bootstrap`. Every site's stack then deploys into it with a stack name derived from the slug (for example, `sf-site-<slug>`).

### Deploy script contract

The CI job calls each site's deploy script the same way:

| Aspect | Contract |
| --- | --- |
| Location and call | A fixed path in the repo, called as `<script> <git-sha>` from the repo root |
| Inputs | The SHA argument, plus the AWS CI/CD variables from the environment. No interactive prompts |
| Behavior | Idempotent. Builds the site at that SHA and runs `cdk deploy` for the site's stack, which creates or updates the bucket and uploads the build |
| Output | Exit code 0 on success, non-zero on failure. Prints the site URL, which the job reports as the environment URL |

### GitLab setup per site (done by a human, before the first chat)

1. **Create the project** in the factory's GitLab group, with **"Initialize repository with a README"** checked, so `main` exists.
2. **Protect `main`:** allowed to push = No one or Maintainers, allowed to merge = Maintainers. This is the only gate; no approval rules or other merge checks are required.
3. **Add the AWS CI/CD variables** (protected and masked), unless they're already set on the group.
4. **Give the factory access**: its GitLab service account (created once by a top-level group Owner) is a Developer member of the sites group, which covers every project in it. Developers can push branches and open MRs, but can't push or merge to protected `main`. That makes "the factory never merges or deploys" a GitLab permission, not just a factory rule.

Then tell the agent the project path in chat. The factory adds everything else, including the CI pipeline, through its first MR.

## Changes made outside the factory

Developers can open and merge MRs in a site repo directly in GitLab, and merging deploys them like any other change. The factory doesn't watch for them. It **catches up the next time it's used on the site**: a chat change request or a status question.

**Catch-up step (start of every factory action on a site):**
1. Clone the current `main`.
2. Compare it with the last commit the factory produced or reconciled (`lastReconciledSha` in `.factory/site.json`). If there are commits since then, they came from outside the factory.
3. The agent reads those commits and their diffs, and tells the user in chat what changed. For example: "Since my last change, 2 MRs were merged by developers: new Team page, footer links updated."
4. **Code wins.** Developer changes are never reverted or "fixed" unless the user asks for it.
5. Derived state is refreshed to match the code, and included in the factory's next MR:
   - `site-plan.json`: new, removed or renamed pages and components.
   - `brief.md`: only if the brand or content direction clearly changed, and only after asking.
6. If Figma is linked, developer changes that differ from Figma show up in the discrepancy check like any other difference. The user can mark them intentional.

**What this means for developers** (documented in each site's `AGENTS.md` and README):
- Work as in any Astro repo, and follow the conventions in `AGENTS.md`: tokens, component locations, page structure.
- They don't need to update anything in `.factory/`; the factory reconciles it. They may edit `brief.md` if they want to steer future factory changes.
- Their MRs get the same CI checks, and merging deploys, exactly like factory MRs.

## Figma discrepancy check

This runs whenever a site with a linked Figma file is being changed, and on request ("Does Acme match Figma?").

**Figma is only read when a chat triggers it.** There is no scheduled polling and no Figma webhook. A Figma edit has no effect on the site until someone asks for a change, or a Figma check, in chat. Even then, nothing found in Figma is applied without the user's approval.

| Discrepancy type | How it's found |
| --- | --- |
| **Figma changed since last sync** | Code compares the current Figma version with `.factory/figma-version.json` and diffs the new design spec against `.factory/design-spec.json` by node ID. It reports added, removed or changed pages, sections, text and tokens |
| **Site differs from Figma** | For example, a developer's MR or changes made through chat requests. Screenshots of the site on `main` are compared with Figma frame renders by the `visual-reviewer` agent, which lists concrete differences |

The agent presents the list grouped by page and asks, per item or in bulk:
- **Apply:** include it in this change.
- **Skip for now:** ask again next time.
- **Intentional:** the site should differ from Figma here. It is recorded in `.factory/divergences.json` and not raised again, unless that Figma element changes later.

The diff itself is code, not LLM, so the list is exact and repeatable. The LLM only describes it and applies it.

## Site state (in each site repo)

Factory state lives in the site repo under `.factory/`, versioned and reviewable with the code:

| File | Purpose |
| --- | --- |
| `site.json` | Site slug, design source (`brief`, `figma`, or both), Figma file key if linked, site URL, `lastReconciledSha` |
| `brief.md` | Design brief from the chat: purpose, audience, brand, tone, content notes. Updated as the site evolves |
| `design-spec.json` | Figma only: normalized design spec last synced |
| `figma-version.json` | Figma only: version ID and timestamp last synced |
| `site-plan.json` | Pages, routes and components, and for Figma sites which frames they come from |
| `divergences.json` | Figma only: intentional differences from Figma |

Each site repo also has an `AGENTS.md` describing its structure and conventions, including which files are protected (see "Site infrastructure"). The builder agent reads it on every change; human developers can use it too.

The factory's own storage (existing LibSQL) is an index: site → GitLab project, open factory MR, chat thread. If it's lost, it can be rebuilt from the repos. **What's live** always comes from GitLab's `production` environment, never from factory storage.

## Site infrastructure

Each site repo owns its AWS infrastructure as an **AWS CDK app in `infra/`** (to start, one S3 website bucket), next to the site code, the deploy script and the CI pipeline. The factory owns no AWS resources, keeps no infrastructure state, and has no AWS credentials.

- **Changes go through MRs like everything else**, and take effect when the deploy job runs after merge.
- **The factory treats infrastructure files as protected:**
  - The `site-builder` doesn't edit infrastructure, deploy or CI files during normal content and design changes.
  - It edits them only when the user explicitly asks (for example, "add a custom domain to Acme") and the approved change plan lists them.
  - Such MRs are labeled `infrastructure`, and their description calls out the AWS changes so reviewers look closely.
  - The protected paths are listed in `AGENTS.md`.
- **New sites:** `create-site` adds infrastructure code from the template to the human-created project, parameterized for the site (slug, region). The first merge to `main` creates the infrastructure.
- **One shared AWS account, so names must not collide.** The template derives every resource name from the site slug (for example, `sf-site-<slug>-*`) and tags each resource with it. Each repo's infrastructure code has to keep to that convention, so one site's deploy can't change another site's resources.
- **Developers** can change infrastructure through their own MRs. The catch-up step reports such changes in chat, and highlights them.

## Agents

| Agent | Job | Tools |
| --- | --- | --- |
| **`site-manager`** (Studio entry point) | Talk to the user, report outside changes and deploy status, gather requirements, run discrepancy checks, get plan approval, start workflows | `ask_user`, `submit_plan`, site lookup and status tools (read-only GitLab: MRs, pipelines, environments, job logs), Figma discrepancy check, and the workflows below (via `workflows: {...}`) |
| `site-planner` | New site: brief or design spec → site plan. Update: request plus approved discrepancies → scoped change plan | None (structured output) |
| `site-builder` | Write or edit the Astro site in the sandbox, fix verification failures, resolve rebase conflicts. Doesn't touch infrastructure, deploy or CI files unless the change plan explicitly includes them | Workspace filesystem + sandbox (`git`, `npm`, `astro`), with no GitLab or AWS credentials |
| `visual-reviewer` | Compare screenshots with Figma renders, the brief, or the current `main`, and list concrete differences | None (images in, findings out) |
| `reference-viewer` (built) | Describe the look and motion of a website someone gives as an example, from headless-browser screenshots (after loading and while scrolling) and the animation libraries the page uses, for `view_reference_site` | None (images in, description out) |

Built so far for visual checks: create-site, update-site and iterate-site have a `look` step after the checks. It screenshots the affected pages from the build (desktop and mobile, offline), shows them to the builder for one round of fixes, and adds them to the MR. The `visual-reviewer` comparisons with Figma are still to come.

- The factory agents get no scheduling tools (unlike the starter `agent`, which has `start_schedule`), so nobody can set up a recurring Figma sync or site update through chat.
- The `site-manager` keeps memory per chat thread, so a site's conversation can continue over days. It always reloads the site from the repo rather than trusting memory.

## Workflows

The `site-manager` starts them after the user approves. Each one ends when the MR is opened or updated, so no workflow sits suspended waiting on a human. After that, GitLab takes over: review, merge, deploy.

```
 create-site                    update-site
 1. Check human-created          1. Sync to the open factory MR's
    project; copy Astro            branch, or a new branch from
    template (site, CDK, CI)       main; catch up on outside
 2. Brief → tokens/plan            changes; read .factory/
    or Figma → spec/plan        2. Sync approved Figma changes
                                   and record divergences      revert-change
 3. Builder builds site         3. Builder applies change plan  1. Identify merged MRs to
        │                          (minimal edits)                 undo; user confirms
        │                              │                        2. git revert on a branch
        └──────────────┬───────────────┘                        3. → verify-and-publish
                       ▼
          verify-and-publish (shared, nested)
          1. Build, type-check, links, a11y (same checks as CI)
          2. Visual checks:
             - changed pages vs Figma (if used) or brief
             - unchanged pages vs current main (regressions)
             └── fix loop (max ~3) back to the builder
          3. Rebase on main if it moved (for example, a developer
             merged meanwhile); builder resolves conflicts
          4. Push; open a new MR, or add an "Update N" section to the
             open one. Descriptions stay short: what changes, files,
             checks, warnings only when needed
          5. Return MR link and screenshots to the chat
                       │
                       ▼
          GitLab: MR pipeline → review → merge → deploy job
```

- `iterate-site` (quick feedback on an open MR): builder → type check and build → push, no planner or approval, and dependencies aren't reinstalled unless `package-lock.json` changed.
- One open factory MR per site. Further changes requested while it's open are added to it, so a site can be iterated on before anyone merges. Developer MRs don't count toward this limit.
- Design diffing and GitLab writes (push, open MR, comment) are step code. Agents never get GitLab-write tools directly, and nothing in the factory can merge or deploy.

## Hosting the factory

To start, the factory runs on one machine, and Studio is reachable from the local network.

- **Two servers, one exposed:** the Mastra server (agents, workflows, full API, Studio in development) listens on `localhost` only. A gateway in the same process is the only thing on the network. It serves the Site Manager chat app, sign-in and settings, and forwards an allowlist of Site Manager chat and conversation calls to Mastra with the user's session. Everything else in the Mastra API is unreachable from the network.
- **Sign in with GitLab.** People open the chat app and sign in with GitLab. Only members of the sites group, Developer or above by default, get in. Sessions are factory-signed, last 12 hours, live in an HttpOnly cookie, and are revoked on sign-out. Writes through the gateway need a matching `Origin` and a custom header (CSRF), and every response carries strict security headers. Studio isn't part of the shared setup: its sign-in screen for custom providers needs a Mastra Enterprise license in production, and the chat app is simpler for designers anyway.
- **Shell access on this machine:** the starter `agent` can run shell commands in its workspace. Before sharing on the network, remove it from the registered agents. The factory agents' sandbox should be limited to the site work directories.
- **Process:** start with `npm run dev`. Once the setup is stable, run the built server (`npm run build` then `npm run start`) under a process manager so it restarts on crash or reboot. Keep the machine from sleeping.
- **State is local:** `mastra.db` (chat threads, workflow runs, site index) lives on this machine. The site repos are the real source of truth, so losing the machine loses chat history but not sites. Back up `mastra.db` if the history matters.
- **Later:** move to an always-on host (a small VM, or Mastra platform) when more people rely on it or it needs to be reachable off the local network.

## Integrations (`src/mastra/integrations/`)

- **Figma** (REST, `FIGMA_TOKEN`):
  - Files: `GET /v1/files/:key` for the document tree, text, styles and components.
  - Versions: `GET /v1/files/:key/versions` to detect changes since the last sync.
  - Images: `GET /v1/images/:key` to render frames to PNG and export icons as SVG.
  - Image fills: `GET /v1/files/:key/images`.
  - Variables (`/variables/local`) only work on Enterprise plans, so use them when available and fall back to styles otherwise.
  - Output: a `DesignSpec` (zod schema) keyed by stable node IDs, so two versions can be diffed.
- **GitLab** (REST v4, `GITLAB_TOKEN` with the Developer role, `GITLAB_GROUP_ID`):
  - Check a project before first use: it exists, the token can push branches, and `main` is protected. The factory doesn't create projects or change settings.
  - Push branches with `git` over HTTPS from the sandbox; open and update MRs; post comments.
  - Read MR state, pipelines, job logs, and the `production` environment's deployments. Update the factory's own MR descriptions.

## Site template (`templates/astro-site/`)

A pre-built Astro + Tailwind starter. It includes:
- Layout, SEO, sitemap and 404 page
- Tailwind config driven by a generated `tokens.json`, from either the brief or Figma
- An `AGENTS.md` describing its conventions and protected files
- **`infra/`:** a CDK app (TypeScript) with one stack per site: an S3 bucket with static website hosting and public read, and a `BucketDeployment` of `dist/` (see "Basic S3 website"). Stack and resource names are derived from the slug
- **`scripts/deploy.sh`:** the deploy script, following the contract above
- **`.gitlab-ci.yml`:**
  - on MRs: the checks plus `cdk synth`
  - on `main`: only the `deploy` job (it runs `astro check`, then deploys), which runs automatically on merge and also on a manual "Run pipeline". It uses the `production` environment and a `resource_group`
- A README section for developers on how to work alongside the factory


## Configuration

```
GITLAB_OAUTH_CLIENT_ID= # sign-in with GitLab (OAuth application on the sites group)
GITLAB_OAUTH_CLIENT_SECRET=
FACTORY_PUBLIC_URL=     # how people reach the factory
FACTORY_SECRET=         # master secret for sessions and key encryption
GITLAB_TOKEN=           # personal access token of the factory's service account (Developer in the group): api, write_repository
GITLAB_GROUP_ID=        # group the factory creates site repos in
# No AWS credentials: a human adds them in GitLab as protected, masked CI/CD variables
```

**Per-person keys:** each person adds their own Anthropic key, and a Figma token if they use designs, on `/factory/settings`. Keys are tested before saving, stored encrypted (AES-256-GCM, key derived from `FACTORY_SECRET`), and only used for that person's requests, chosen in trusted server code from the verified session. They never go through the chat and aren't saved with workflow runs. Without sign-in, `ANTHROPIC_API_KEY` and `FIGMA_TOKEN` from `.env` are used (local single-user mode).

The `ollama()` helper and `local-agent` stay as an option for experiments.

## Proposed layout

```
src/mastra/
  agents/site-manager.ts, site-planner.ts, site-builder.ts, visual-reviewer.ts
  workflows/create-site.ts, update-site.ts, iterate-site.ts, revert-change.ts,
            verify-and-publish.ts
  tools/site-status.ts, figma-discrepancies.ts
  integrations/figma.ts, gitlab.ts
  schemas/design-spec.ts, site-plan.ts, change-plan.ts, site-state.ts
  lib/design-diff.ts
templates/astro-site/     # includes infrastructure, deploy script and CI pipeline
```

## Phases

| Phase | Scope | Done when |
| --- | --- | --- |
| **0. Foundations** | Network binding plus sign-in (before anyone else connects), config, `.factory/` state format, `DesignSpec` keyed by node ID, Astro template with `AGENTS.md`, client stubs | Template builds; schemas have tests |
| **1. Chat → site through GitLab (no Figma)** | `site-manager` in Studio; requirements gathering and plan approval; `create-site` and `update-site` pushing branches and opening MRs in human-created projects; sandboxed builder; checks with fix loop; status in chat; catch-up on developer changes | From a Studio chat, a site is created from a description as an MR, merged and deployed, then changed twice, each as a small MR |
| **2. Figma as an option** | Figma client, create from Figma, link/unlink, one-off frame references, discrepancy check with apply/skip/intentional | A Figma edit is found on the next chat change, the agent asks about it, and only approved items are applied |
| **3. Review loop** | Rebase the open MR on a moved `main`, screenshots or preview links for each update | An MR whose `main` moved meanwhile still applies cleanly after a chat change |
| **4. Deploy follow-up** | Failed-deploy logs in chat, `revert-change` | A failed deploy is explained in chat; a revert MR from chat rolls a change back when merged |
| **5. Quality and operations** | Preview deploys per MR, Lighthouse/axe gates, cost and trace dashboards in Studio, custom domains | Every MR has a preview link; cost per change is visible |

Phase 1 works against real GitLab projects from the start; use a dedicated test project per trial site.

## Risks and open questions

- **Quality without Figma:** sites from a description depend on a good brief and a good template. Worth investing in template variety (a few layout styles) and in the agent asking good questions.
- **Figma file conventions:** discrepancy checks are only as reliable as the node IDs. Proposed conventions:
  - frames named `<Page> / Desktop` and `<Page> / Mobile`
  - auto layout used
  - text as real text layers
  - components for repeated parts
  - frames not deleted and recreated

  Need to agree on these with whoever produces the designs.
- **Discrepancy noise:** visual comparison can flag trivial differences (font rendering, spacing by a pixel). Tune the reviewer to report only meaningful ones, and let "intentional" silence repeats.
- **Drift:** over many iterations without Figma, the site's style can drift. The brief and tokens in the repo keep it consistent; the agent should prefer existing components and tokens.
- **Merging is deploying:** anyone who can merge to `main` can put a change live. Protected `main`, with merge limited to Maintainers, is the only control, so who has Maintainer access on site projects matters.
- **No pipeline gate on merge:** without the "pipelines must succeed" setting, an MR with failing checks can still be merged. The deploy job then fails on the build and nothing goes live, but the failure shows up after merge instead of before. Turning the setting on later is a one-click change per project.
- **GitLab comments aren't read by the factory.** Feedback has to come through the chat; reviewers who only comment in GitLab need someone to pass it on.
- **Developers bypassing conventions:** a developer MR that ignores `AGENTS.md` conventions (hard-coded colors, new page structure) makes later factory changes less reliable. Review and CI are the guard. The catch-up step notes convention breaks to the user, but doesn't fix them unasked.
- **Shared AWS account:** a mistake in one site's infrastructure code (a wrong name or a broad permission) could affect other sites. Review of `infrastructure`-labeled MRs and the naming convention are the main guard. Scoping the CI role's permissions by resource tag or name prefix makes isolation stronger.
- **Rollback speed:** a revert MR goes through CI and review, so it takes minutes. For emergencies, GitLab's Re-deploy of an earlier deployment is one click, outside the factory. It re-runs that old commit's own deploy script and CDK code, which is consistent but could undo later infrastructure changes.
- **Single machine:** if it's off or asleep, nobody can use the factory. Sites keep running, and developers can still change and deploy them through GitLab.
- **Fonts and images:** font licensing, and the quality of uploaded or Figma-exported images.
- **Public S3 buckets in a shared account:** new S3 buckets have Block Public Access on by default, so the CDK stack turns it off for the site bucket only. That works unless Block Public Access is also turned on for the **whole AWS account**, which organizations often enforce. Then the public bucket policy is rejected and the first deploy fails. Check the account setting before the first site, or move to CloudFront with a private bucket.
- **HTTP only:** S3 website endpoints don't support HTTPS or custom domains. That's fine for internal or test sites; public sites will want CloudFront, which is a CDK change in the template and each repo.
- **Long-lived AWS keys in GitLab:** access keys in CI/CD variables should belong to an IAM user limited to CloudFormation, S3 and the CDK bootstrap roles, and be rotated. GitLab OIDC to an IAM role avoids keys entirely, if wanted later.
- **Who can click deploy:** running a pipeline on protected `main`, and re-deploying, are limited to people allowed to merge to `main` (Maintainers), the same as merging.
- **Cost:** Claude usage per change (build, discrepancy checks and fix loops). Track it with Mastra observability from day one.
