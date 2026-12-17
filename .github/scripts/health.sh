#!/usr/bin/env bash
set -euo pipefail

if [[ "$STAGE" == prod ]]; then
  curl --fail --silent --show-error --retry 5 --max-time 15 --retry-all-errors "https://api.$DOMAIN/api/health" |
    jq -e --arg domain "$DOMAIN" '.ok == true and .service == "turbostart-router" and .stage == "prod" and .domain == $domain'
  status=$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' "https://$DOMAIN/")
  [[ "$status" == 200 ]]
else
  for url in "https://canary.$DOMAIN/" "https://api.canary.$DOMAIN/api/health"; do
    result=$(curl -sS --max-time 15 -o /dev/null -w '%{http_code} %{redirect_url}' "$url")
    [[ "$result" == '302 https://'*'.cloudflareaccess.com/'* || "$result" == '403 '* ]]
  done
fi
