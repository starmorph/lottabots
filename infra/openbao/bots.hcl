# BOT credential service. Reachable only on Render's private network.
# Self-initialization runs once, on first start with an empty disk; later edits to
# the initialize blocks do not apply to a running store. See docs/bot-vault.md.
ui            = false
api_addr      = "https://127.0.0.1:8200"
cluster_addr  = "http://127.0.0.1:8201"

storage "raft" {
  path    = "/var/data/openbao"
  node_id = "render-bots-vault"
}

listener "tcp" {
  address     = "0.0.0.0:8200"
  tls_cert_file = "/run/openbao/tls.crt"
  tls_key_file = "/run/openbao/tls.key"
  tls_min_version = "tls12"
}

seal "static" {
  current_key_id = "v1"
  current_key    = "file:///run/openbao/seal-v1.key"
}

# Metadata only: request and response values are HMAC-hashed, never logged in plaintext.
audit "file" "stdout" {
  description = "BOT credential service audit log, sent to Render logs."
  options {
    file_path = "stdout"
  }
}

initialize "transit" {
  request "mount" {
    operation = "update"
    path      = "sys/mounts/transit"
    data      = { type = "transit" }
  }
  request "key" {
    operation = "update"
    path      = "transit/keys/bot-secrets"
    data      = { type = "aes256-gcm96", derived = true }
  }
}

initialize "providers" {
  request "mount" {
    operation = "update"
    path = "sys/mounts/providers"
    data = { type = "kv" }
  }
}
initialize "policies" {
  request "worker" {
    operation = "update"
    path = "sys/policies/acl/render-bots-worker"
    data = {
      policy = <<-EOT
        path "providers/gemini" { capabilities = ["read"] }
        path "providers/openrouter" { capabilities = ["read"] }
      EOT
    }
  }
  request "web" {
    operation = "update"
    path      = "sys/policies/acl/render-bots-gateway"
    data = {
      policy = <<-EOT
        path "providers/gemini" { capabilities = ["create","update"] }
        path "providers/openrouter" { capabilities = ["create","update"] }
        path "transit/encrypt/bot-secrets" { capabilities = ["update"] }
        path "transit/decrypt/bot-secrets" { capabilities = ["update"] }
      EOT
    }
  }
  # Trusted maintenance identity. Rewrap itself never returns plaintext, but this
  # role can issue gateway identities and must be protected as an administrator.
  request "operator" {
    operation = "update"
    path      = "sys/policies/acl/render-bots-operator"
    data = {
      policy = <<-EOT
        path "transit/keys/bot-secrets" { capabilities = ["read"] }
        path "transit/keys/bot-secrets/rotate" { capabilities = ["update"] }
        path "transit/keys/bot-secrets/config" { capabilities = ["update"] }
        path "transit/rewrap/bot-secrets" { capabilities = ["update"] }
        path "auth/approle/role/render-bots-gateway/secret-id*" { capabilities = ["create", "update", "list"] }
        path "auth/approle/role/render-bots-gateway/custom-secret-id" { capabilities = ["update"] }
        path "auth/approle/role/render-bots-operator/secret-id*" { capabilities = ["create", "update", "list"] }
        path "auth/approle/role/render-bots-operator/custom-secret-id" { capabilities = ["update"] }
        path "auth/token/accessors" { capabilities = ["list"] }
        path "auth/token/lookup-accessor" { capabilities = ["update"] }
        path "auth/token/revoke-accessor" { capabilities = ["update"] }
        path "auth/approle/role/render-bots-worker/secret-id*" { capabilities = ["create","update","list"] }
        path "auth/approle/role/render-bots-worker/custom-secret-id" { capabilities = ["update"] }
        path "sys/audit" { capabilities = ["read"] }
      EOT
    }
  }
}

initialize "approle" {
  request "enable" {
    operation = "update"
    path      = "sys/auth/approle"
    data      = { type = "approle" }
  }

  request "web-role" {
    operation = "update"
    path      = "auth/approle/role/render-bots-gateway"
    data = {
      token_policies     = ["render-bots-gateway"]
      token_ttl          = "1h"
      token_max_ttl      = "4h"
      secret_id_ttl      = "0"
      secret_id_num_uses = 0
    }
  }
  request "web-role-id" {
    operation = "update"
    path      = "auth/approle/role/render-bots-gateway/role-id"
    data      = { role_id = "render-bots-gateway" }
  }
  request "web-secret-id" {
    operation = "update"
    path      = "auth/approle/role/render-bots-gateway/custom-secret-id"
    data = {
      secret_id = {
        eval_type       = "string"
        eval_source     = "env"
        env_var         = "BOT_VAULT_SECRET_ID"
        require_present = true
      }
    }
  }

  request "worker-role" {
    operation = "update"
    path      = "auth/approle/role/render-bots-worker"
    data = {
      token_policies     = ["render-bots-worker"]
      token_ttl          = "1h"
      token_max_ttl      = "4h"
      secret_id_ttl      = "0"
      secret_id_num_uses = 0
    }
  }
  request "worker-role-id" {
    operation = "update"
    path      = "auth/approle/role/render-bots-worker/role-id"
    data      = { role_id = "render-bots-worker" }
  }
  request "worker-secret-id" {
    operation = "update"
    path      = "auth/approle/role/render-bots-worker/custom-secret-id"
    data = {
      secret_id = {
        eval_type       = "string"
        eval_source     = "env"
        env_var         = "BOT_VAULT_WORKER_SECRET_ID"
        require_present = true
      }
    }
  }

  request "operator-role" {
    operation = "update"
    path      = "auth/approle/role/render-bots-operator"
    data = {
      token_policies     = ["render-bots-operator"]
      token_ttl          = "15m"
      token_max_ttl      = "1h"
      secret_id_ttl      = "0"
      secret_id_num_uses = 0
    }
  }
  request "operator-role-id" {
    operation = "update"
    path      = "auth/approle/role/render-bots-operator/role-id"
    data      = { role_id = "render-bots-operator" }
  }
  request "operator-secret-id" {
    operation = "update"
    path      = "auth/approle/role/render-bots-operator/custom-secret-id"
    data = {
      secret_id = {
        eval_type       = "string"
        eval_source     = "env"
        env_var         = "BOT_VAULT_OPERATOR_SECRET_ID"
        require_present = true
      }
    }
  }
}
