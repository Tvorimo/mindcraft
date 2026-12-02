#!/bin/sh

set -e

if [ "$#" -eq 1 ] && { [ "$1" = --help ] || [ "$1" = -h ]; }; then
    printf '%s\n' 'Usage: start_bots.sh' 'Recreate and start the Mindcraft Compose service in the foreground.'
    exit 0
fi
if [ "$#" -ne 0 ]; then
    printf '%s\n' 'Usage: start_bots.sh' >&2
    exit 2
fi

cd "$(dirname "$0")/.."
exec docker compose up --force-recreate mindcraft
