#!/bin/sh
set -eu
umask 077

case "${1:-panel}" in
  panel)
    exec setpriv --reuid=10001 --regid=10001 --clear-groups --bounding-set=-all --no-new-privs \
      conda run --no-capture-output -n telegram-admin-panel python -m uvicorn panel.main:app \
      --host 0.0.0.0 --port 8000 --no-proxy-headers
    ;;
  telegram) module=panel.td_service; port=8001 ;;
  browser) module=panel.browser_service; port=8002 ;;
  *) exit 2 ;;
esac

# Docker may reuse this namespace on restart. Replace the previous rules in one transaction.
if nft list table inet chat_workspace >/dev/null 2>&1; then
  delete_previous='delete table inet chat_workspace'
else
  delete_previous=''
fi
nft -f - <<EOF
$delete_previous
table inet chat_workspace {
  chain input {
    type filter hook input priority 0; policy drop;
    ct state established,related accept
    ip saddr 127.0.0.1 ip daddr 127.0.0.1 meta l4proto tcp accept
    ip saddr 172.31.149.2 tcp dport $port accept
  }
  chain output {
    type filter hook output priority 0; policy drop;
    ct state established,related accept
    ip saddr 127.0.0.1 ip daddr 127.0.0.1 meta l4proto tcp accept
    ip daddr 172.31.149.2 tcp dport 1080 accept
  }
}
EOF

export PANEL_WORKER_EGRESS_READY=1
exec setpriv --reuid=10001 --regid=10001 --clear-groups --bounding-set=-all --no-new-privs \
  conda run --no-capture-output -n telegram-admin-panel python -m uvicorn "$module:app" \
  --host 0.0.0.0 --port "$port" --no-proxy-headers
