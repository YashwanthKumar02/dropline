# Deploying DropLine to your AWS account

One-time setup, run by you with an admin profile. After it, every push to `main` deploys through GitHub Actions
with short-lived credentials (OIDC). No AWS keys are stored anywhere.

## How the permissions are split (least privilege)

```
GitHub Actions ──OIDC──> dropline-github-deploy   can: change sets on stack dropline-dev, upload to one bucket,
                                                       pass dropline-cfn-exec to CloudFormation. Nothing else.
CloudFormation ────────> dropline-cfn-exec        can: create/update/delete resources named dropline-dev-*
                                                       (+ the few APIs that have no resource-level scoping)
Each Lambda ───────────> its own generated role    can: only the DynamoDB actions its route needs (template.yaml)
```

A stolen CI token can only redeploy this stack. It can't read the table, create an EC2 instance, or touch other
stacks. **Remaining risk, for the interview:** the exec role may put *inline* policies on `dropline-dev-*` roles
(SAM needs that for the function policies), so someone able to change the template and push to `main` could
widen a function's permissions. A permissions boundary on those roles would close that.

## 0. Tools and variables

Install AWS CLI v2 and SAM CLI. Then, in Git Bash:

```bash
export AWS_PROFILE=your-admin-profile
export AWS_REGION=ap-south-1                 # pick yours; the load test results will name it
export ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
export GITHUB_REPO=your-user/dropline        # owner/name
export SAM_BUCKET=dropline-artifacts-$ACCOUNT_ID-$AWS_REGION
```

## 1. Check the Lambda concurrency limit (decides ConcurrencyCap)

```bash
aws lambda get-account-settings --query AccountLimit.ConcurrentExecutions
```

The template reserves 7 × 20 (API) + 1 (admitter) + 2 (restock) + 2 (fulfil) = **145**, and Lambda insists on
keeping 100 unreserved. So you need a limit of **at least 245**. New accounts often have **10**: then set
`ConcurrencyCap=0` in `infra/samconfig.toml` (no reservations; API Gateway's 200 rps throttle still caps load)
and, if you want the caps, request a quota increase in Service Quotas.

## 2. A $5 budget alarm (do this first)

```bash
cat > /tmp/budget.json <<'EOF'
{ "BudgetName": "dropline-5usd", "BudgetLimit": { "Amount": "5", "Unit": "USD" },
  "TimeUnit": "MONTHLY", "BudgetType": "COST" }
EOF
cat > /tmp/notifications.json <<EOF
[
  { "Notification": { "NotificationType": "ACTUAL", "ComparisonOperator": "GREATER_THAN", "Threshold": 80, "ThresholdType": "PERCENTAGE" },
    "Subscribers": [{ "SubscriptionType": "EMAIL", "Address": "you@example.com" }] },
  { "Notification": { "NotificationType": "FORECASTED", "ComparisonOperator": "GREATER_THAN", "Threshold": 100, "ThresholdType": "PERCENTAGE" },
    "Subscribers": [{ "SubscriptionType": "EMAIL", "Address": "you@example.com" }] }
]
EOF
aws budgets create-budget --account-id $ACCOUNT_ID \
  --budget file:///tmp/budget.json --notifications-with-subscribers file:///tmp/notifications.json
```

Replace `you@example.com` with your address before running. A budget only *alerts*; it never stops spending.

## 3. The token secret (SSM SecureString)

CloudFormation can't create SecureStrings, so this lives outside the stack:

```bash
aws ssm put-parameter --name /dropline/dev/token-secret --type SecureString \
  --value "$(openssl rand -base64 48)"
```

It's encrypted with the AWS-managed `aws/ssm` key, whose key policy already lets SSM decrypt for principals in
your account, so the functions need only `ssm:GetParameter` (granted in the template), not `kms:Decrypt`.

## 4. Artifact bucket for `sam deploy`

```bash
aws s3api create-bucket --bucket $SAM_BUCKET --region $AWS_REGION \
  --create-bucket-configuration LocationConstraint=$AWS_REGION   # omit this line in us-east-1
aws s3api put-bucket-lifecycle-configuration --bucket $SAM_BUCKET --lifecycle-configuration \
  '{"Rules":[{"ID":"expire","Status":"Enabled","Filter":{},"Expiration":{"Days":30}}]}'
```

New buckets block public access by default. The lifecycle rule keeps old build zips from piling up.

## 5. GitHub OIDC provider and the two roles

```bash
fill() { sed -e "s/ACCOUNT_ID/$ACCOUNT_ID/g" -e "s/REGION/$AWS_REGION/g" \
             -e "s#GITHUB_REPO#$GITHUB_REPO#g" -e "s/SAM_BUCKET/$SAM_BUCKET/g" "$1"; }

# Once per account. If your CLI insists on a thumbprint, add:
#   --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1   (AWS no longer checks it for GitHub)
aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com \
  --client-id-list sts.amazonaws.com

aws iam create-role --role-name dropline-cfn-exec \
  --assume-role-policy-document "$(fill infra/iam/cfn-exec-trust-policy.json)"
aws iam put-role-policy --role-name dropline-cfn-exec --policy-name dropline-dev-resources \
  --policy-document "$(fill infra/iam/cfn-exec-policy.json)"

aws iam create-role --role-name dropline-github-deploy \
  --assume-role-policy-document "$(fill infra/iam/github-trust-policy.json)"
aws iam put-role-policy --role-name dropline-github-deploy --policy-name deploy-dropline-dev \
  --policy-document "$(fill infra/iam/github-deploy-policy.json)"
```

The trust policy accepts only tokens for `repo:$GITHUB_REPO:ref:refs/heads/main`: pull requests and other
branches, and forks, can't assume the role.

## 6. GitHub repository variables (not secrets: none of these are sensitive)

```bash
gh variable set AWS_REGION --body "$AWS_REGION"
gh variable set SAM_BUCKET --body "$SAM_BUCKET"
gh variable set AWS_DEPLOY_ROLE_ARN --body "arn:aws:iam::$ACCOUNT_ID:role/dropline-github-deploy"
gh variable set CFN_EXEC_ROLE_ARN --body "arn:aws:iam::$ACCOUNT_ID:role/dropline-cfn-exec"
```

## 7. First deploy

Either push to `main`, or from your machine (same roles, same command as CI):

```bash
export CFN_EXEC_ROLE_ARN=arn:aws:iam::$ACCOUNT_ID:role/dropline-cfn-exec
make deploy
```

Then create a drop and try the API:

```bash
DROP_ID=demo STARTS_IN=120 STOCK=500 make seed
API=$(aws cloudformation describe-stacks --stack-name dropline-dev \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)
TOKEN=$(curl -s -X POST $API/session | python -c "import sys,json;print(json.load(sys.stdin)['token'])")
curl -s $API/drops/demo -H "authorization: Bearer $TOKEN"
```

To use the React app against it: `VITE_API_URL=$API npm run dev -w web` (CORS allows `http://localhost:5173`).

Optional alarm emails: `aws sns subscribe --topic-arn <AlarmTopic ARN> --protocol email --notification-endpoint you@example.com`.

## 8. Tear down

```bash
make destroy                    # the stack: functions, table, queues, API, log group, alarms, schedule
# What lives outside the stack, if you're done for good:
aws s3 rb s3://$SAM_BUCKET --force
aws ssm delete-parameter --name /dropline/dev/token-secret
aws iam delete-role-policy --role-name dropline-github-deploy --policy-name deploy-dropline-dev
aws iam delete-role --role-name dropline-github-deploy
aws iam delete-role-policy --role-name dropline-cfn-exec --policy-name dropline-dev-resources
aws iam delete-role --role-name dropline-cfn-exec
aws iam delete-open-id-connect-provider \
  --open-id-connect-provider-arn arn:aws:iam::$ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com
aws budgets delete-budget --account-id $ACCOUNT_ID --budget-name dropline-5usd
```

Keep `dropline-cfn-exec` until *after* `make destroy`: CloudFormation uses it to delete the stack.

## What it costs idle

No VPC, no NAT gateway, no provisioned capacity. Idle, the only steady activity is the admitter: one short
invocation a minute (~43k/month, well inside the 1M free requests). On-demand DynamoDB, SQS, API Gateway and
Lambda all cost $0 with no traffic. A load test is the thing that costs money; M7 estimates it before you run it.
