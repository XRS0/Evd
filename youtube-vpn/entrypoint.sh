#!/bin/sh
set -eu

proxy_port="${WARP_PROXY_PORT:-40000}"
local_port="${WARP_LOCAL_PROXY_PORT:-40001}"
for specification in "$proxy_port:WARP_PROXY_PORT" "$local_port:WARP_LOCAL_PROXY_PORT"; do
  value="${specification%%:*}"
  name="${specification#*:}"
  case "$value" in
    ''|*[!0-9]*) echo "$name must be a TCP port" >&2; exit 1 ;;
  esac
  if [ "$value" -lt 1 ] || [ "$value" -gt 65535 ]; then
    echo "$name must be between 1 and 65535" >&2
    exit 1
  fi
done
if [ "$proxy_port" -eq "$local_port" ]; then
  echo "WARP_PROXY_PORT and WARP_LOCAL_PROXY_PORT must differ" >&2
  exit 1
fi

service_pid=""
relay_pid=""
shutdown() {
  warp-cli --accept-tos disconnect >/dev/null 2>&1 || true
  if [ -n "$relay_pid" ]; then
    kill -TERM "$relay_pid" >/dev/null 2>&1 || true
  fi
  if [ -n "$service_pid" ]; then
    kill -TERM "$service_pid" >/dev/null 2>&1 || true
  fi
}
trap 'exit 0' INT TERM
trap shutdown EXIT

mkdir -p /run/dbus /run/cloudflare-warp /var/lib/cloudflare-warp
rm -f /run/dbus/pid
dbus-daemon --system --fork
warp-svc >/proc/1/fd/1 2>/proc/1/fd/2 &
service_pid=$!

attempt=0
until warp-cli --accept-tos --no-ansi status >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 30 ]; then
    echo "WARP daemon did not become ready" >&2
    exit 1
  fi
  sleep 1
done

if ! warp-cli --accept-tos --no-ansi registration show >/dev/null 2>&1; then
  warp-cli --accept-tos --no-ansi registration new
fi
warp-cli --accept-tos --no-ansi mode proxy
warp-cli --accept-tos --no-ansi proxy port "$local_port"
warp-cli --accept-tos --no-ansi connect

attempt=0
until warp-cli --accept-tos --no-ansi status 2>/dev/null | grep -q 'Status update: Connected'; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ]; then
    echo "WARP failed to connect" >&2
    warp-cli --accept-tos --no-ansi status >&2 || true
    exit 1
  fi
  sleep 1
done

socat "TCP4-LISTEN:${proxy_port},fork,reuseaddr" "TCP4:127.0.0.1:${local_port}" \
  >/proc/1/fd/1 2>/proc/1/fd/2 &
relay_pid=$!
echo "Cloudflare WARP SOCKS5 proxy is ready on internal port $proxy_port"

while kill -0 "$service_pid" 2>/dev/null && kill -0 "$relay_pid" 2>/dev/null; do
  sleep 5
done
echo "WARP daemon or SOCKS5 relay exited unexpectedly" >&2
exit 1
