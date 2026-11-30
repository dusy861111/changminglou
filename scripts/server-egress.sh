#!/bin/bash
# 生产机出站基线：只限制 cml-app / cml-worker 两个用户。
# 允许：loopback、DNS(53)、HTTPS(443)、SMTP(465/587)；其余拒绝。
# root / sshd / cloudflared 不受影响。
set -euo pipefail

CHAIN=CML_EGRESS
APP_UID="$(id -u cml-app)"
WORKER_UID="$(id -u cml-worker)"

iptables -N "$CHAIN" 2>/dev/null || true
iptables -F "$CHAIN"
iptables -A "$CHAIN" -o lo -j ACCEPT
iptables -A "$CHAIN" -p udp --dport 53 -j ACCEPT
iptables -A "$CHAIN" -p tcp --dport 53 -j ACCEPT
iptables -A "$CHAIN" -p tcp --dport 443 -j ACCEPT
iptables -A "$CHAIN" -p tcp --dport 465 -j ACCEPT
iptables -A "$CHAIN" -p tcp --dport 587 -j ACCEPT
iptables -A "$CHAIN" -j REJECT

for uid in "$APP_UID" "$WORKER_UID"; do
  if ! iptables -C OUTPUT -m owner --uid-owner "$uid" -j "$CHAIN" 2>/dev/null; then
    iptables -A OUTPUT -m owner --uid-owner "$uid" -j "$CHAIN"
  fi
done

echo "egress baseline applied: app=$APP_UID worker=$WORKER_UID"
