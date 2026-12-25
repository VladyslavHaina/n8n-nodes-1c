#!/bin/bash
# Loads our 1C extension from extension/src into the base "trade" in onec-real, after 1C's own syntax check.
# Usage: extension.sh safe|unsafe, the state of the extension's Safe mode.
set -eu
cd "$(dirname "$0")"
docker exec onec-real rm -rf /tmp/extension
docker cp -q ../../../extension/src onec-real:/tmp/extension
docker exec -i -e ONEC_USER=n8n onec-real bash -eu <<'IN'
# Designer needs the base to itself. A stopped Apache stays as a zombie here, so only live ones count.
apache2ctl stop
while ps -C apache2 -o stat= | grep -qv Z; do sleep 0.5; done
trap 'apache2ctl start' EXIT
/data/bin/onec.sh extension trade /tmp/extension n8n_Polidataverse </dev/null
/data/bin/onec.sh check trade n8n_Polidataverse </dev/null
IN
sleep 1
curl -fsS -X POST -u n8n: -d "${1:-safe}" http://127.0.0.1:18080/trade/hs/setup/extension
