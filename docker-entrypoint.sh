#!/bin/sh
set -e

su-exec nginx node /app/lobby/server.mjs &
lobby_pid=$!
nginx -g 'daemon off;' &
nginx_pid=$!

trap 'kill -TERM "$lobby_pid" "$nginx_pid" 2>/dev/null; wait; exit 0' TERM INT

while kill -0 "$lobby_pid" 2>/dev/null && kill -0 "$nginx_pid" 2>/dev/null; do
  sleep 1
done
kill -TERM "$lobby_pid" "$nginx_pid" 2>/dev/null || true
wait
