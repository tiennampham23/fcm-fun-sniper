#!/usr/bin/env bash

BASE_URL="https://frontend-api-v3.pump.fun/coins-v2/user-created-coins/BBpPd5PAeu2n7cNgn9jpWpRwf3Xcq3MeToDzYMwinKVN"
LIMIT=10
INTERVAL=30
SEARCH="messi"
TMPFILE=$(mktemp)

TG_TOKEN="8853416756:AAH-O61FRCww3dPxzfuqUAn8_WAYD1Crb1Y"
TG_CHAT="-1003930370284"

send_telegram() {
  local message="$1"
  curl -s -X POST "https://api.telegram.org/bot${TG_TOKEN}/sendMessage" \
    -d chat_id="${TG_CHAT}" \
    -d parse_mode="Markdown" \
    -d text="$message" > /dev/null
}

echo "Starting poll every ${INTERVAL}s — scanning all coins for '${SEARCH}' in name..."
echo "Press Ctrl+C to stop."
echo ""

attempt=0

while true; do
  attempt=$((attempt + 1))
  timestamp=$(date '+%Y-%m-%d %H:%M:%S')
  offset=0
  page=1
  > "$TMPFILE"

  echo "[$timestamp] Attempt #$attempt — scanning all pages..."

  while true; do
    url="${BASE_URL}?limit=${LIMIT}&offset=${offset}"
    response=$(curl -s "$url")

    if [ $? -ne 0 ]; then
      echo "  Page $page (offset=$offset) — curl failed, skipping..."
      break
    fi

    # DEBUG: print raw response on first page of first attempt
    if [ "$attempt" -eq 1 ] && [ "$page" -eq 1 ]; then
      echo "  [DEBUG] Raw response (first 300 chars): ${response:0:300}"
    fi

    # Try both array and object with a coins/data key
    coins=$(echo "$response" | jq -r 'if type == "array" then . elif .coins then .coins elif .data then .data else [] end | .[] | [.name, .mint] | @tsv' 2>/dev/null)
    count=$(echo "$response" | jq 'if type == "array" then length elif .coins then .coins | length elif .data then .data | length else 0 end' 2>/dev/null)

    echo "$coins" | while IFS=$'\t' read -r name mint; do
      [ -z "$name" ] && continue
      lower=$(echo "$name" | tr '[:upper:]' '[:lower:]')
      if [[ "$lower" == *"${SEARCH}"* ]]; then
        echo "$name|$mint" >> "$TMPFILE"
      fi
    done

    echo "  Page $page (offset=$offset) — $count coins scanned"

    if [ "$count" -lt "$LIMIT" ]; then
      break
    fi

    offset=$((offset + LIMIT))
    page=$((page + 1))
  done

  if [ -s "$TMPFILE" ]; then
    echo ""
    echo "FOUND '${SEARCH}'!"
    echo ""

    while IFS='|' read -r name mint; do
      echo "Name:             $name"
      echo "Contract Address: $mint"
      echo "Link:             https://gmgn.ai/sol/token/${mint}"
      echo "---"

      tg_message="🚨 *${name}*"$'\n\n'
      tg_message+="\`${mint}\`"$'\n\n'
      tg_message+="[View on GMGN](https://gmgn.ai/sol/token/${mint})"

      send_telegram "$tg_message"
      echo "  Telegram notification sent!"
    done < "$TMPFILE"

    rm -f "$TMPFILE"
    exit 0
  else
    echo "  Not found — retrying in ${INTERVAL}s..."
    echo ""
  fi

  sleep "$INTERVAL"
done
