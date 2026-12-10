# AWS setup for site deploys

Site deploys run in each site's GitLab pipeline: `scripts/deploy.sh` runs `cdk deploy` for the stack `sf-site-<slug>` (see `templates/astro-site/infra/app.ts`). This page covers the one-time AWS setup, with permissions limited to what site stacks need.

Replace `<ACCOUNT_ID>` and `<REGION>` throughout.

## How CDK deploy permissions work

1. The GitLab CI credentials only **assume** the roles `cdk bootstrap` created.
2. The deploy role starts a CloudFormation deployment.
3. CloudFormation creates the resources with the **CloudFormation execution role**. By default that role has `AdministratorAccess`.

Limiting step 3 is what limits what a site repo's infrastructure code can create.

## 1. Policy for the CloudFormation execution role

A site stack contains:
- an S3 bucket with a bucket policy
- a Lambda function and a Lambda layer, used by `BucketDeployment` to upload files
- a second Lambda function that empties the bucket when the stack is deleted
- IAM roles for those functions, with inline policies and `AWSLambdaBasicExecutionRole`
- a CloudWatch log group for each function

**Deleting the stack deletes all of it**, including the bucket and the live site: the bucket is emptied first, and nothing is retained.

CloudFormation names them after the stack, so everything starts with `sf-site-`. The Lambda layer is the exception, so layer actions are scoped to the account.

Save as `sf-site-cfn-execution-policy.json`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "SiteBuckets",
      "Effect": "Allow",
      "Action": [
        "s3:CreateBucket",
        "s3:DeleteBucket",
        "s3:ListBucket",
        "s3:GetBucket*",
        "s3:PutBucket*",
        "s3:DeleteBucketPolicy",
        "s3:DeleteBucketWebsite",
        "s3:GetEncryptionConfiguration",
        "s3:PutEncryptionConfiguration"
      ],
      "Resource": "arn:aws:s3:::sf-site-*"
    },
    {
      "Sid": "ReadCdkAssets",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:GetObjectVersion"],
      "Resource": "arn:aws:s3:::cdk-hnb659fds-assets-<ACCOUNT_ID>-<REGION>/*"
    },
    {
      "Sid": "DeploymentFunctions",
      "Effect": "Allow",
      "Action": [
        "lambda:CreateFunction",
        "lambda:DeleteFunction",
        "lambda:GetFunction",
        "lambda:GetFunctionConfiguration",
        "lambda:UpdateFunctionCode",
        "lambda:UpdateFunctionConfiguration",
        "lambda:InvokeFunction",
        "lambda:TagResource",
        "lambda:UntagResource",
        "lambda:ListTags"
      ],
      "Resource": "arn:aws:lambda:<REGION>:<ACCOUNT_ID>:function:sf-site-*"
    },
    {
      "Sid": "SiteLogGroups",
      "Effect": "Allow",
      "Action": [
        "logs:CreateLogGroup",
        "logs:DeleteLogGroup",
        "logs:DescribeLogGroups",
        "logs:PutRetentionPolicy",
        "logs:DeleteRetentionPolicy",
        "logs:TagResource",
        "logs:UntagResource",
        "logs:ListTagsForResource"
      ],
      "Resource": "arn:aws:logs:<REGION>:<ACCOUNT_ID>:log-group:sf-site-*"
    },
    {
      "Sid": "DeploymentLayers",
      "Effect": "Allow",
      "Action": ["lambda:PublishLayerVersion", "lambda:DeleteLayerVersion", "lambda:GetLayerVersion"],
      "Resource": "arn:aws:lambda:<REGION>:<ACCOUNT_ID>:layer:*"
    },
    {
      "Sid": "DeploymentRoles",
      "Effect": "Allow",
      "Action": [
        "iam:CreateRole",
        "iam:DeleteRole",
        "iam:GetRole",
        "iam:TagRole",
        "iam:UntagRole",
        "iam:UpdateAssumeRolePolicy",
        "iam:PutRolePolicy",
        "iam:DeleteRolePolicy",
        "iam:GetRolePolicy",
        "iam:ListRolePolicies",
        "iam:ListAttachedRolePolicies"
      ],
      "Resource": "arn:aws:iam::<ACCOUNT_ID>:role/sf-site-*"
    },
    {
      "Sid": "OnlyBasicLambdaManagedPolicy",
      "Effect": "Allow",
      "Action": ["iam:AttachRolePolicy", "iam:DetachRolePolicy"],
      "Resource": "arn:aws:iam::<ACCOUNT_ID>:role/sf-site-*",
      "Condition": {
        "ArnEquals": { "iam:PolicyARN": "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole" }
      }
    },
    {
      "Sid": "PassRolesOnlyToLambda",
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": "arn:aws:iam::<ACCOUNT_ID>:role/sf-site-*",
      "Condition": { "StringEquals": { "iam:PassedToService": "lambda.amazonaws.com" } }
    }
  ]
}
```

What this rules out:
- **Other resource types:** a site stack can't create EC2, RDS, users or anything else.
- **Other resources:** it can't touch resources outside the `sf-site-` prefix.
- **Managed policies:** it can't attach any managed policy except basic Lambda logging.
- **Deletions:** CloudFormation can delete `sf-site-` buckets, functions, roles and log groups, which is needed to delete a site's stack. It can't delete anything else.

## 2. Apply it

With admin credentials, in the account and region you bootstrapped:

```shell
aws iam create-policy \
  --policy-name SfSiteCfnExecution \
  --policy-document file://sf-site-cfn-execution-policy.json

# Re-run bootstrap: updates the existing CDKToolkit stack in place and replaces
# AdministratorAccess on the execution role with the policy above.
npx cdk bootstrap aws://<ACCOUNT_ID>/<REGION> \
  --cloudformation-execution-policies arn:aws:iam::<ACCOUNT_ID>:policy/SfSiteCfnExecution
```

Check it: in IAM, the role `cdk-hnb659fds-cfn-exec-role-<ACCOUNT_ID>-<REGION>` should now list only `SfSiteCfnExecution`.

**Before you run it:** the bootstrap is shared by every CDK app in that account and region. If anything else there is deployed with CDK, it would lose its broad permissions too. Look in CloudFormation for stacks that aren't `sf-site-*` and have CDK metadata. If there are any, use a separate bootstrap for the sites instead, with a qualifier such as `sfsite`. That needs a matching setting in the site template.

## 3. IAM user for GitLab CI

It only needs to assume the bootstrap roles:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "sts:AssumeRole",
      "Resource": "arn:aws:iam::<ACCOUNT_ID>:role/cdk-hnb659fds-*"
    }
  ]
}
```

Its access key goes into GitLab as protected, masked CI/CD variables (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION`) on the sites group.

## Remaining risk

The policy allows **inline** policies on `sf-site-*` roles, because the upload function needs one. A malicious infrastructure change merged into a site's `main` could give such a role broad permissions and run a function with it. The guards are:
- **Review:** infrastructure files are protected in the factory, labeled in MRs, and only Maintainers can merge.
- **Permissions boundary:** a further step if needed. Bootstrap with `--custom-permissions-boundary`, and require the boundary on created roles.

## If a deploy fails with AccessDenied

The policy was written from the synthesized stack. It hasn't been tested against a real deployment yet. If the first deploy fails, open the stack's events in CloudFormation. The failed resource shows the denied action. Add that action to the matching statement, then update the policy with `aws iam create-policy-version --set-as-default`.
