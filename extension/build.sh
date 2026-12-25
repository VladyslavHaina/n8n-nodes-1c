#!/bin/bash
# Builds extension/n8n_Polidataverse.cfe from src/. Needs 1C's ibcmd, which comes with the full platform's server part.
# Usage: IBCMD=/opt/1cv8/x86_64/8.3.27.2342/ibcmd extension/build.sh
set -eu
cd "$(dirname "$0")"
db=$(mktemp -d)
trap 'rm -rf "$db"' EXIT
"$IBCMD" infobase create --db-path="$db" --create-database
"$IBCMD" infobase config import --db-path="$db" --extension=n8n_Polidataverse src
"$IBCMD" infobase config save --db-path="$db" --extension=n8n_Polidataverse n8n_Polidataverse.cfe
