#!/bin/zsh
set -euo pipefail
app_link=$(~/.local/bin/t3 pair --base-dir ~/.software-factory/t3 --ttl 5m --scope orchestration:read --label 'Factory workflow viewer' | sed -n 's/^App link: //p')
[[ "$app_link" == t3code://pair\?* ]] && open "$app_link"
