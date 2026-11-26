#!/bin/bash
# Rebuilds the base "trade" in the running container onec-real from nothing: configuration, users, sample data.
set -eu
cd "$(dirname "$0")"
xml=$(mktemp -d)
python3 gen.py "$xml"
docker exec onec-real rm -rf /tmp/trade-xml
docker cp "$xml" onec-real:/tmp/trade-xml
rm -rf "$xml"
docker exec -i onec-real bash -eu <<'IN'
# Designer must not read the rest of this script from stdin.
onec() { /data/bin/onec.sh "$@" </dev/null; }
onec create trade
onec load trade /tmp/trade-xml
# Apache keeps the deleted base open until its workers restart. Publishing restarts it for every base, so that is
# done once; later a graceful reload lets the requests of other bases finish.
if [ -f /var/www/1c/trade/default.vrd ]; then apache2ctl graceful; else onec publish trade; fi
IN
sleep 3
curl -fsS -X POST http://127.0.0.1:18080/trade/hs/setup/run
python3 seed.py
