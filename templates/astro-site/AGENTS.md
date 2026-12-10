# Site conventions

This is a website (Astro + Tailwind CSS), maintained by the
software factory and by developers. Read this before changing anything. It applies
to AI agents and humans alike.

## What this site is

- **Static pages by default.** Pages build to static HTML (`output: 'static'` in
  `astro.config.mjs`) served from S3. Server-side features (form handling, logins,
  databases, payments) are added as AWS resources in `infra/` or through a third-party
  service. That's an infrastructure change, and secrets never go in the site's code.
- **Deployed by GitLab CI/CD.** Merging to `main` deploys. There is no other deploy path.

## Structure

| Path | What it holds |
| --- | --- |
| `src/pages/` | One `.astro` file per route. `index.astro` is `/`, `about.astro` is `/about/`. `404.astro` must exist |
| `src/layouts/BaseLayout.astro` | The only page layout: HTML head, SEO tags, header and footer. Every page uses it |
| `src/components/` | Reusable pieces. Prefer an existing component over new markup |
| `src/data/site.json` | Site name, description, navigation and footer text |
| `src/styles/tokens.json` | **Design tokens**: colors, fonts and radii. The only place colors and fonts are defined |
| `src/styles/global.css` | Tailwind import and base styles. Rarely needs changes |
| `src/styles/fonts.css`, `public/fonts/` | Self-hosted web fonts, written by the factory from the design |
| `src/assets/images/` | Photos and images, optimized at build time |
| `public/` | Static files served as-is (favicon, images, downloads) |
| `.factory/` | Factory state (see below) |

## Styling rules

- Use Tailwind utilities with **token names**: `bg-primary`, `text-foreground`,
  `text-muted-foreground`, `border-border`, `bg-muted`, `font-heading`, `rounded-md`.
- **Never hard-code colors or fonts** (`#1d4ed8`, `text-blue-700`, inline `style`).
  To change or add a color, edit `src/styles/tokens.json`. `scripts/tokens.mjs`
  turns it into Tailwind theme variables on every build.
- Layout widths: content sits in `max-w-5xl` containers (see `Section.astro`).
- Mobile first: every page must work from 360px wide upward.

## Images and fonts

- **Images** live in `src/assets/images/`. Use Astro's `<Image>` with an imported file, which converts them to optimized WebP at build time:
  ```astro
  ---
  import { Image } from 'astro:assets';
  import photo from '../assets/images/photo.png';
  ---
  <Image src={photo} alt="What the photo shows" width={640} class="rounded-md" />
  ```
  Set `width` to the largest size it's shown at. Always write meaningful `alt` text (`alt=""` only for decoration). Use `public/` only for files that must keep their exact URL (favicon, downloads).
- **Fonts** are self-hosted: `src/styles/fonts.css` holds the `@font-face` rules and the files are in `public/fonts/`. Use them through the `font-heading` and `font-body` tokens, never by loading fonts from Google or another service.

## Adding a page

1. Create `src/pages/<name>.astro` using `BaseLayout` with a `title` and `description`.
2. Build it from `Section` and other existing components.
3. Add it to `nav` in `src/data/site.json` if it should appear in the header.

## Protected files

These control infrastructure and deployment. **Don't change them as part of a content
or design change.** Change them only when the change is explicitly about infrastructure,
and call it out in the merge request:

- `infra/` (AWS CDK app: the S3 website bucket)
- `cdk.json`
- `scripts/deploy.sh`
- `.gitlab-ci.yml`
- `astro.config.mjs` (`output`, `build.format`, `site`)
- `package.json` (libraries are added only through an approved change plan; the factory installs them outside the agent sandbox)
- `package-lock.json`

## Factory state (`.factory/`)

Maintained by the software factory. Developers don't need to update it; the factory
reconciles it with the code on its next change.

| File | Purpose |
| --- | --- |
| `site.json` | Slug (names the AWS stack, `sf-site-<slug>`; never change it after the first deploy), design source, site URL, Figma link |
| `brief.md` | Design brief: purpose, audience, brand, tone. Developers may edit it to steer future factory changes |
| `site-plan.json` | Pages and components, and the Figma frames they come from |

## Checks

CI doesn't run on every push to a branch. Checks (`npm run check`, `npm run build`, `npm run test` if present, `npm run synth`) run on a branch when the Software Factory reviews its merge request, or when someone starts a pipeline on the branch in GitLab (Build > Pipelines > Run pipeline). On `main` there's a single deploy job: it runs `npm run check` (astro check), then the deploy script, which builds and runs `cdk deploy`. Any failure stops it before anything goes live.
Run them locally before pushing.
