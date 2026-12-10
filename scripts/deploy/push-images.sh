#!/usr/bin/env bash
# Build the three Dockerfile targets and push them to the ECR repos created by Terraform.
#
#   scripts/deploy/push-images.sh <image-tag>
#
# Requires: docker (buildx), aws CLI authenticated via SSO/profile (no static keys),
# and `terraform apply` having created the repositories.
set -euo pipefail

TAG="${1:?usage: push-images.sh <image-tag>}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TF_DIR="${TF_DIR:-$ROOT/terraform}"

REPOS_JSON="$(terraform -chdir="$TF_DIR" output -json ecr_repositories)"
repo_url() { echo "$REPOS_JSON" | python3 -c "import json,sys; print(json.load(sys.stdin)['$1'])"; }

SERVER="$(repo_url server)"
REGISTRY="${SERVER%%/*}"
REGION="$(echo "$REGISTRY" | cut -d. -f4)"

aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$REGISTRY"

for target in server worker dashboard; do
  url="$(repo_url "$target")"
  echo "==> building $target -> $url:$TAG"
  docker buildx build --platform linux/amd64 --target "$target" -t "$url:$TAG" --push "$ROOT"
done

echo "Pushed tag $TAG. Next: terraform apply -var image_tag=$TAG"
