#!/bin/sh
# One line per download Reelix looks after: state, upload ratio, name (tab-separated).
# Runs in the agent's shell, with the agent's own token, like any command the agent types.
set -eu
limit=200
offset=0
while :; do
	page="$(reelix download status --all --limit "$limit" --offset "$offset" --json)"
	count="$(printf '%s' "$page" | jq 'length')"
	printf '%s' "$page" | jq -r '.[] | [.state, ((.live.ratio // "-") | tostring), .name] | @tsv'
	if [ "$count" -lt "$limit" ]; then
		break
	fi
	offset=$((offset + limit))
done
