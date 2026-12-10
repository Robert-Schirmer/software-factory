# Website

A website built with [Astro](https://astro.build) and Tailwind CSS,
hosted on Amazon S3. Created by the software factory; developers can change it too.

## Develop

```sh
npm ci
npm run dev        # http://localhost:4321
```

| Command | What it does |
| --- | --- |
| `npm run dev` | Local dev server with hot reload |
| `npm run build` | Build the static site to `dist/` |
| `npm run check` | Type-check pages and components |
| `npm run synth` | Synthesize the AWS CloudFormation template (no AWS access needed) |

Read [`AGENTS.md`](AGENTS.md) for conventions: design tokens instead of hard-coded
colors, the shared layout, and which files are protected.

## Working alongside the factory

- Open merge requests as usual. Your changes are kept; the factory picks them up
  the next time it changes the site.
- You don't need to update `.factory/`. You may edit `.factory/brief.md` to steer
  future factory changes.

## Deploy

Deploys run in GitLab CI/CD (`.gitlab-ci.yml`):

- **Merge to `main`** deploys automatically.
- **Build → Pipelines → Run pipeline** on `main` deploys without a merge.
- **Operate → Environments → production → Re-deploy** puts an earlier deployment
  back live (rollback).

The `deploy` job runs `scripts/deploy.sh <git-sha>`, which builds the site and runs
`cdk deploy` for the stack in `infra/app.ts`: an S3 bucket with static website
hosting, named after the slug in `.factory/site.json`. The site URL appears on the
production environment in GitLab.

### One-time setup

- CI/CD variables on the project or group, marked **Protected** and **Masked**:
  `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION`.
- The AWS account and region bootstrapped once: `npx cdk bootstrap`.
- S3 Block Public Access must not be enforced for the whole AWS account,
  because the site bucket is public-read.
- `main` protected, with merging limited to Maintainers.

To remove the site from AWS, delete the `sf-site-<slug>` CloudFormation stack (or run `npx cdk destroy`). That deletes everything, including the bucket, its files and the log groups.

Note: S3 website endpoints serve HTTP only. Add CloudFront in `infra/app.ts` for
HTTPS and a custom domain.
