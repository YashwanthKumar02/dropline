# deploy/destroy/seed/load/verify need AWS_REGION (deploy also SAM_BUCKET, CFN_EXEC_ROLE_ARN): docs/DEPLOY.md
.PHONY: install dev dev-api dev-web test test-int lint typecheck down deploy destroy seed load verify

STACK_OUTPUT = aws cloudformation describe-stacks --stack-name dropline-dev --region $(AWS_REGION) --output text \
  --query "Stacks[0].Outputs[?OutputKey=='$(1)'].OutputValue"

install:
	npm ci

dev:
	docker compose up -d dynamodb-local
	npm run table:local --workspace api

# Run these two in separate terminals after `make dev`, then open http://localhost:5173
dev-api:
	npm run dev --workspace api

dev-web:
	npm run dev --workspace web

test:
	npm test

# --force-recreate: DynamoDB Local's in-memory store grows with every run (157 MiB -> 787 MiB seen) and slows down.
test-int:
	docker compose up -d --force-recreate dynamodb-local
	npm run test:int

lint:
	npm run lint

typecheck:
	npm run typecheck

down:
	docker compose down

# The same commands CI runs. sam's esbuild builder needs esbuild on PATH.
deploy:
	@test -n "$(AWS_REGION)" -a -n "$(SAM_BUCKET)" -a -n "$(CFN_EXEC_ROLE_ARN)" || (echo "set AWS_REGION, SAM_BUCKET, CFN_EXEC_ROLE_ARN" && exit 1)
	cd infra && PATH="$(CURDIR)/node_modules/.bin:$$PATH" sam build
	cd infra && sam deploy --region $(AWS_REGION) --s3-bucket $(SAM_BUCKET) --role-arn $(CFN_EXEC_ROLE_ARN)

# Deletes the whole stack, table included. What lives outside the stack: docs/DEPLOY.md section 8.
destroy:
	@test -n "$(AWS_REGION)" || (echo "set AWS_REGION" && exit 1)
	sam delete --stack-name dropline-dev --region $(AWS_REGION) --no-prompts

seed:
	@test -n "$(AWS_REGION)" || (echo "set AWS_REGION" && exit 1)
	TABLE_NAME=$$($(call STACK_OUTPUT,TableName)) node api/scripts/seed-drop.mjs

# k6 runs in its official image, so there's nothing to install. Summary JSON lands in load/results/.
# MSYS_NO_PATHCONV stops Git Bash on Windows rewriting /load into a Windows path.
load:
	@test -n "$(AWS_REGION)" || (echo "set AWS_REGION" && exit 1)
	mkdir -p load/results
	MSYS_NO_PATHCONV=1 docker run --rm -v "$(CURDIR)/load:/load" grafana/k6 run \
	  -e API_URL=$$($(call STACK_OUTPUT,ApiUrl)) -e DROP_ID=$${DROP_ID:-demo} \
	  --summary-export=/load/results/summary.json /load/drop.js

verify:
	@test -n "$(AWS_REGION)" || (echo "set AWS_REGION" && exit 1)
	TABLE_NAME=$$($(call STACK_OUTPUT,TableName)) npm run load:verify
