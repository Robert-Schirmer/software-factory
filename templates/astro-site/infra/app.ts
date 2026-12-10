// AWS infrastructure for this site: one CloudFormation stack, `sf-site-<slug>`.
//
// Basic setup: an S3 bucket with static website hosting and public read,
// plus a BucketDeployment that uploads the Astro build (dist/) on every deploy.
// Deleting the stack deletes everything in it, including the bucket and the
// live site (the bucket is emptied first).
// HTTP only (S3 website endpoints don't serve HTTPS). Add CloudFront here for
// HTTPS, a custom domain and a private bucket.
//
// Run through the CDK CLI (see cdk.json); Node runs this file directly.
// Prerequisite: the AWS account/region has been bootstrapped once (`cdk bootstrap`).
import { readFileSync } from 'node:fs';
import { App, CfnOutput, CfnResource, RemovalPolicy, Stack, Tags } from 'aws-cdk-lib';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { BlockPublicAccess, Bucket } from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment';

type SiteState = { slug: string };

const site = JSON.parse(readFileSync(new URL('../.factory/site.json', import.meta.url), 'utf8')) as SiteState;
if (!/^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$/.test(site.slug)) {
  throw new Error(`Invalid slug "${site.slug}" in .factory/site.json (lowercase letters, digits and dashes)`);
}

const stackName = `sf-site-${site.slug}`;
const app = new App();

const stack = new Stack(app, stackName, {
  stackName,
  description: `Static website for ${site.slug} (managed by the site repo)`,
  // Account and region come from the AWS credentials in the environment
  // (GitLab CI/CD variables in the deploy job).
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});

// All sites share one AWS account, so tag everything with the site slug.
Tags.of(stack).add('sf-site', site.slug);

const bucket = new Bucket(stack, 'SiteBucket', {
  // No explicit name: CDK generates a globally unique one from the stack name.
  websiteIndexDocument: 'index.html',
  websiteErrorDocument: '404.html',
  publicReadAccess: true,
  // Allow the public-read bucket policy, but keep ACLs blocked.
  blockPublicAccess: BlockPublicAccess.BLOCK_ACLS_ONLY,
  // Delete the bucket with the stack; CDK empties it first (S3 can't delete a non-empty bucket).
  removalPolicy: RemovalPolicy.DESTROY,
  autoDeleteObjects: true,
});

// Logs of the upload function, deleted with the stack (otherwise Lambda creates
// a log group on its own that outlives the stack).
const deployLogs = new LogGroup(stack, 'DeploySiteLogs', {
  retention: RetentionDays.ONE_MONTH,
  removalPolicy: RemovalPolicy.DESTROY,
});

// The function CDK adds to empty the bucket on deletion logs here, so its logs
// are deleted with the stack too. (CDK has no option for this; set it directly.)
const autoDeleteLogs = new LogGroup(stack, 'AutoDeleteObjectsLogs', {
  retention: RetentionDays.ONE_MONTH,
  removalPolicy: RemovalPolicy.DESTROY,
});
const autoDeleteHandler = stack.node
  .tryFindChild('Custom::S3AutoDeleteObjectsCustomResourceProvider')
  ?.node.tryFindChild('Handler') as CfnResource | undefined;
if (!autoDeleteHandler) throw new Error('CDK changed how it empties buckets; update infra/app.ts');
autoDeleteHandler.addPropertyOverride('LoggingConfig', { LogGroup: autoDeleteLogs.logGroupName });

new BucketDeployment(stack, 'DeploySite', {
  sources: [Source.asset(new URL('../dist', import.meta.url).pathname)],
  destinationBucket: bucket,
  // Remove files that are no longer part of the build.
  prune: true,
  memoryLimit: 512,
  logGroup: deployLogs,
});

new CfnOutput(stack, 'BucketName', { value: bucket.bucketName });
new CfnOutput(stack, 'WebsiteURL', { value: bucket.bucketWebsiteUrl });
