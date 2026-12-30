#!/usr/bin/env bash
# Members of group qanet can only reach this machine (loopback and the local Docker bridges).
set -euo pipefail
groupadd -f qanet
usermod -aG qanet runner
for host in finda.sale www.finda.sale api.finda.sale connect.squareup.com connect.squareupsandbox.com api.resend.com api.twilio.com api.anthropic.com; do
  echo "127.0.0.1 $host" >> /etc/hosts
done
iptables -A OUTPUT -m owner --gid-owner qanet -o lo -j ACCEPT
iptables -A OUTPUT -m owner --gid-owner qanet -d 172.16.0.0/12 -j ACCEPT
iptables -A OUTPUT -m owner --gid-owner qanet -j REJECT
ip6tables -A OUTPUT -m owner --gid-owner qanet -o lo -j ACCEPT || true
ip6tables -A OUTPUT -m owner --gid-owner qanet -j REJECT || true
