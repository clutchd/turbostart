#!/usr/bin/env bash
set -euo pipefail

required=(CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN SPRITES2_API_TOKEN)
args=(--stage "$STAGE" --no-input --yes)
if [[ "$STAGE" == prod ]]; then
  required+=(STRIPE_API_KEY WORKOS_PROD_CLIENT_ID WORKOS_PROD_API_KEY)
else
  required+=(CANARY_ACCESS_AUD CANARY_ACCESS_ISSUER WORKOS_CANARY_CLIENT_ID WORKOS_CANARY_API_KEY)
  if [[ "$WITH_ROUTER" == true ]]; then
    args+=(--with-router)
  fi
fi

for name in "${required[@]}"; do
  if [[ ! ${!name:-} =~ [^[:space:]] ]]; then
    echo "::error::Missing $STAGE environment setting for $name"
    exit 1
  fi
done

bun run deploy "${args[@]}"
