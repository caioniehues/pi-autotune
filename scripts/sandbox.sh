#!/bin/sh
# An isolated pi config for trying /learn by hand; the real ~/.pi/agent is never touched.
#   scripts/sandbox.sh up [--fake]       make it (--fake: test/fake-pi.mjs plays every model) and print how to start pi
#   scripts/sandbox.sh manifest          hash every file and folder of its agent dir (not sessions/ or pi-autotune/), to compare before and after
#   scripts/sandbox.sh wait BLOCK TEXT [SECONDS]   wait until a rex block shows TEXT (default 300 s)
#   scripts/sandbox.sh down              delete it, with its copy of auth.json
set -e
repo=$(cd "$(dirname "$0")/.." && pwd)
box="${XDG_CACHE_HOME:-$HOME/.cache}/pi-autotune-sandbox"
model=anthropic/claude-haiku-4-5

case "$1" in
up)
	rm -rf "$box"
	mkdir -p "$box/agent/pi-autotune" "$box/cache" "$box/proj"
	cp "$HOME/.pi/agent/auth.json" "$box/agent/auth.json"
	chmod 600 "$box/agent/auth.json"
	printf '{"defaultProvider":"%s","defaultModel":"%s","quietStartup":true,"collapseChangelog":true}\n' "${model%%/*}" "${model#*/}" >"$box/agent/settings.json"
	if [ "$2" = "--fake" ]; then
		printf '{"improver":"%s","piCommand":["%s","%s"]}\n' "$model" "$(command -v node)" "$repo/test/fake-pi.mjs" >"$box/agent/pi-autotune/config.json"
	else
		printf '{"improver":"%s"}\n' "$model" >"$box/agent/pi-autotune/config.json"
	fi
	echo "Start pi in $box/proj:"
	echo "  cd $box/proj && PI_CODING_AGENT_DIR=$box/agent XDG_CACHE_HOME=$box/cache pi -e $repo/src/index.ts"
	echo "or in a rex tab:"
	echo "  rex window new sandbox --focus=false -c $box/proj --env PI_CODING_AGENT_DIR=$box/agent --env XDG_CACHE_HOME=$box/cache -- pi -e $repo/src/index.ts"
	if [ "$2" = "--fake" ]; then echo "Put DISCOVER in the session's request: fake pi then proposes a skill."; fi
	;;
manifest)
	cd "$box/agent"
	find . ! -path './sessions*' ! -path './pi-autotune*' -type d | sort
	find . ! -path './sessions*' ! -path './pi-autotune*' -type f -print0 | sort -z | xargs -0 sha256sum
	;;
wait)
	end=$(($(date +%s) + ${4:-300}))
	until rex capture -b "$2" --trim | grep -qF -- "$3"; do
		if [ "$(date +%s)" -ge "$end" ]; then
			echo "sandbox: \"$3\" did not appear in $2" >&2
			exit 1
		fi
		sleep 1
	done
	;;
down)
	rm -rf "$box"
	;;
*)
	sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'
	exit 2
	;;
esac
