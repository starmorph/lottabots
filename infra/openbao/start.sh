#!/bin/sh
# Derive the static seal key, then run OpenBao as its own user. Never print secrets.
set -eu
ulimit -c 0
if [ "${#BOT_VAULT_SEAL_SEED}" -lt 32 ]; then
	echo "OpenBao seal seed is missing" >&2
	exit 1
fi
for name in BOT_VAULT_SECRET_ID BOT_VAULT_OPERATOR_SECRET_ID; do
	eval "value=\${$name:-}"
	if [ "${#value}" -lt 32 ]; then
		echo "OpenBao AppRole secret $name is missing" >&2
		exit 1
	fi
done
data=/var/data/openbao
mkdir -p "$data" /run/openbao
chmod 0700 "$data" /run/openbao
umask 077
printf '%s' "render-bots-vault-seal:v1:$BOT_VAULT_SEAL_SEED" | sha256sum | cut -c1-64 | tr -d "\n" > /run/openbao/seal-v1.key
if [ -n "${BOT_VAULT_TLS_CERT_PEM:-}" ] && [ -n "${BOT_VAULT_TLS_KEY_PEM:-}" ]; then
 printf '%s' "$BOT_VAULT_TLS_CERT_PEM" > /run/openbao/tls.crt
 printf '%s' "$BOT_VAULT_TLS_KEY_PEM" > /run/openbao/tls.key
else
 (cd /run/openbao && /openbao/bots/identity)
fi
unset BOT_VAULT_WEB_PIN BOT_VAULT_WORKER_PIN
unset BOT_VAULT_TLS_KEY_PEM
chown -R openbao:openbao "$data" /run/openbao
unset BOT_VAULT_SEAL_SEED
exec su-exec openbao bao server -config=/openbao/bots/bots.hcl
