# =============================================================================
# SSM module — customer-managed KMS key for SecureString parameters (ticket 16)
# =============================================================================
# Module-scoped run against ./modules/ssm directly (not the root config), with
# a mocked aws provider — offline, no API calls, no cost, no credentials.
# Standalone file per the established pattern (see tests/log_retention.tftest.hcl
# and tests/ssl_validation.tftest.hcl) — a module-scoped `module { source = ... }`
# block re-types the mock providers for the whole file it lives in.
#
# aws_kms_key.ssm's key_id/arn are Computed (assigned by AWS at create time),
# so they're unknown under `command = plan` even with a mocked provider —
# mock_resource "aws_kms_key" { defaults = { key_id = ... } } supplies a
# concrete value so aws_ssm_parameter.*.key_id (which references it) can also
# resolve and be asserted on at plan time.
# =============================================================================

mock_provider "aws" {
  mock_resource "aws_kms_key" {
    defaults = {
      key_id = "11111111-2222-3333-4444-555555555555"
      arn    = "arn:aws:kms:ap-south-1:111111111111:key/11111111-2222-3333-4444-555555555555"
    }
  }
}

variables {
  project_name            = "flylive-audio"
  environment             = "production"
  iam_role_name           = "flylive-audio-production-ec2-role"
  aws_region              = "ap-south-1"
  jwt_secret              = "test-jwt-secret"
  laravel_internal_key    = "test-laravel-internal-key"
  session_secret          = "test-session-secret"
  cloudflare_turn_api_key = "test-cf-turn-api-key"
  redis_auth_token        = "test-redis-auth-token"
}

# -----------------------------------------------------------------------------
# modules/ssm/main.tf `aws_kms_key.ssm`: customer-managed (not the AWS-managed
# alias/aws/ssm key), rotation enabled, 30-day deletion window, and an alias
# following the `alias/<project_name>-ssm` convention.
# -----------------------------------------------------------------------------
run "kms_key_is_customer_managed_with_rotation_and_deletion_window" {
  command = plan

  module {
    source = "./modules/ssm"
  }

  assert {
    condition     = aws_kms_key.ssm.enable_key_rotation == true
    error_message = "SSM CMK must have automatic key rotation enabled"
  }

  assert {
    condition     = aws_kms_key.ssm.deletion_window_in_days == 30
    error_message = "SSM CMK must have a 30-day deletion window"
  }

  assert {
    condition     = aws_kms_alias.ssm.name == "alias/flylive-audio-production-ssm"
    error_message = "SSM CMK alias must follow the alias/<project_name>-ssm convention"
  }
}

# -----------------------------------------------------------------------------
# Every SecureString parameter must be encrypted with the customer-managed
# key (not left on the AWS-managed default), and the parameter type itself
# must stay SecureString.
# -----------------------------------------------------------------------------
# command = apply (not plan): aws_kms_key.ssm.key_id is Computed, and even
# under mock_resource defaults it stays unknown at plan time for values
# referenced through another resource's attribute (only the KMS key's own
# attributes resolve at plan; aws_ssm_parameter.*.key_id, which references
# it, does not). Provider is still fully mocked — no real API calls, no
# credentials, no cost — "apply" here only means "let the mocked graph
# resolve," not "touch real infrastructure."
run "securestring_parameters_use_the_customer_managed_key" {
  command = apply

  module {
    source = "./modules/ssm"
  }

  assert {
    condition     = aws_ssm_parameter.jwt_secret.key_id == aws_kms_key.ssm.key_id
    error_message = "jwt_secret parameter must be encrypted with the customer-managed key"
  }

  assert {
    condition     = aws_ssm_parameter.jwt_secret.type == "SecureString"
    error_message = "jwt_secret parameter must remain a SecureString"
  }

  assert {
    condition     = aws_ssm_parameter.laravel_internal_key.key_id == aws_kms_key.ssm.key_id
    error_message = "laravel_internal_key parameter must be encrypted with the customer-managed key"
  }

  assert {
    condition     = aws_ssm_parameter.session_secret.key_id == aws_kms_key.ssm.key_id
    error_message = "session_secret parameter must be encrypted with the customer-managed key"
  }

  assert {
    condition     = aws_ssm_parameter.cloudflare_turn_api_key.key_id == aws_kms_key.ssm.key_id
    error_message = "cloudflare_turn_api_key parameter must be encrypted with the customer-managed key"
  }

  assert {
    condition     = aws_ssm_parameter.redis_auth_token.key_id == aws_kms_key.ssm.key_id
    error_message = "redis_auth_token parameter must be encrypted with the customer-managed key"
  }
}

# -----------------------------------------------------------------------------
# HLS R2 parameters (count-gated on var.broadcast_hls_enabled) must also use
# the customer-managed key when the broadcast tier is on.
# -----------------------------------------------------------------------------
# command = apply for the same reason as the run above — key_id equality
# referenced through another resource's attribute is unknown at plan time.
run "hls_r2_parameters_use_the_customer_managed_key_when_enabled" {
  command = apply

  module {
    source = "./modules/ssm"
  }

  variables {
    broadcast_hls_enabled    = true
    hls_r2_access_key_id     = "test-r2-access-key-id"
    hls_r2_secret_access_key = "test-r2-secret-access-key"
  }

  assert {
    condition     = aws_ssm_parameter.hls_r2_access_key_id[0].key_id == aws_kms_key.ssm.key_id
    error_message = "hls_r2_access_key_id parameter must be encrypted with the customer-managed key"
  }

  assert {
    condition     = aws_ssm_parameter.hls_r2_secret_access_key[0].key_id == aws_kms_key.ssm.key_id
    error_message = "hls_r2_secret_access_key parameter must be encrypted with the customer-managed key"
  }
}

# -----------------------------------------------------------------------------
# The livestream HLS tier shares the R2 keys, so it must create them on its own.
# -----------------------------------------------------------------------------
run "hls_r2_parameters_exist_for_the_livestream_tier_alone" {
  command = apply

  module {
    source = "./modules/ssm"
  }

  variables {
    broadcast_hls_enabled    = false
    livestream_hls_enabled   = true
    hls_r2_access_key_id     = "test-r2-access-key-id"
    hls_r2_secret_access_key = "test-r2-secret-access-key"
  }

  assert {
    condition     = length(aws_ssm_parameter.hls_r2_access_key_id) == 1 && length(aws_ssm_parameter.hls_r2_secret_access_key) == 1
    error_message = "livestream_hls_enabled alone must create both HLS R2 parameters"
  }

  assert {
    condition     = contains(keys(output.parameter_names), "hls_r2_access_key_id") && contains(keys(output.parameter_names), "hls_r2_secret_access_key") && contains(keys(output.parameter_arns), "hls_r2_access_key_id") && contains(keys(output.parameter_arns), "hls_r2_secret_access_key")
    error_message = "Both output maps must list the HLS R2 parameters for the livestream tier"
  }
}

run "hls_r2_parameters_are_absent_when_both_tiers_are_off" {
  command = plan

  module {
    source = "./modules/ssm"
  }

  variables {
    broadcast_hls_enabled  = false
    livestream_hls_enabled = false
  }

  assert {
    condition     = length(aws_ssm_parameter.hls_r2_access_key_id) == 0 && length(aws_ssm_parameter.hls_r2_secret_access_key) == 0
    error_message = "With both HLS tiers off, no HLS R2 parameter may exist"
  }
}

# -----------------------------------------------------------------------------
# JWT rotation overlap (aws-production/28). The AWS tree had no equivalent of
# terraform-vultr's jwt_secret_previous, so a JWT rotation here would have been
# a full audio outage: Laravel flips its signing key instantly, this fleet only
# picks the new value up on an instance refresh, and every token minted in that
# gap would fail verification.
#
# Two properties are load-bearing and pinned here:
#   1. OUTSIDE a rotation (the default "") the parameter does not exist at all —
#      SSM rejects an empty SecureString, and a missing parameter is exactly
#      what user-data.sh's fetch_ssm() turns into "" (MSAB's own default), so
#      steady-state boot behaviour is unchanged.
#   2. DURING a rotation it is a SecureString on the same customer-managed key
#      as every other secret — an overlap secret is still a secret.
# -----------------------------------------------------------------------------
run "jwt_rotation_overlap_parameter_is_absent_outside_a_rotation" {
  command = plan

  module {
    source = "./modules/ssm"
  }

  # jwt_secret_previous deliberately not set — "" is the steady state.
  assert {
    condition     = length(aws_ssm_parameter.jwt_secret_previous) == 0
    error_message = "With no rotation in flight, the jwt-secret-previous parameter must not be created — SSM rejects an empty SecureString, and its absence is what makes JWT_SECRET_PREVIOUS empty at boot"
  }
}

# command = apply for the same reason as the runs above — key_id equality
# referenced through another resource's attribute is unknown at plan time.
run "jwt_rotation_overlap_parameter_is_a_securestring_on_the_cmk" {
  command = apply

  module {
    source = "./modules/ssm"
  }

  variables {
    jwt_secret_previous = "outgoing-jwt-secret-0123456789ab"
  }

  assert {
    condition     = length(aws_ssm_parameter.jwt_secret_previous) == 1
    error_message = "A non-empty jwt_secret_previous must create the rotation-overlap parameter"
  }

  assert {
    condition     = aws_ssm_parameter.jwt_secret_previous[0].name == "/flylive-audio-production/jwt-secret-previous"
    error_message = "The rotation-overlap parameter's name must match what user-data.sh fetches (fetch_ssm \"jwt-secret-previous\")"
  }

  assert {
    condition     = aws_ssm_parameter.jwt_secret_previous[0].type == "SecureString"
    error_message = "The rotation-overlap parameter holds a live secret — it must be a SecureString"
  }

  assert {
    condition     = aws_ssm_parameter.jwt_secret_previous[0].key_id == aws_kms_key.ssm.key_id
    error_message = "jwt_secret_previous parameter must be encrypted with the customer-managed key"
  }
}

# -----------------------------------------------------------------------------
# secrets-repo-cleanup ticket 03 — same rotation-overlap pattern as JWT, now
# for laravel_internal_key, plus the internal_api_key split. All three default
# "" and must create nothing (ship-inert).
# -----------------------------------------------------------------------------
run "ticket_03_internal_key_rotation_and_split_params_absent_by_default" {
  command = plan

  module {
    source = "./modules/ssm"
  }

  assert {
    condition     = length(aws_ssm_parameter.laravel_internal_key_previous) == 0
    error_message = "With no rotation in flight, laravel-internal-key-previous must not be created"
  }

  assert {
    condition     = length(aws_ssm_parameter.internal_api_key) == 0
    error_message = "With no split value supplied, internal-api-key must not be created"
  }

  assert {
    condition     = length(aws_ssm_parameter.internal_api_key_previous) == 0
    error_message = "With no rotation in flight, internal-api-key-previous must not be created"
  }
}

# command = apply for the same reason as the jwt_secret_previous run above —
# key_id equality referenced through another resource's attribute is unknown
# at plan time.
run "ticket_03_internal_key_rotation_and_split_params_present_when_set" {
  command = apply

  module {
    source = "./modules/ssm"
  }

  variables {
    laravel_internal_key_previous = "outgoing-laravel-internal-key-0123456789ab"
    internal_api_key              = "distinct-internal-api-key-0123456789ab"
    internal_api_key_previous     = "outgoing-internal-api-key-0123456789ab"
  }

  assert {
    condition     = length(aws_ssm_parameter.laravel_internal_key_previous) == 1 && aws_ssm_parameter.laravel_internal_key_previous[0].name == "/flylive-audio-production/laravel-internal-key-previous" && aws_ssm_parameter.laravel_internal_key_previous[0].type == "SecureString" && aws_ssm_parameter.laravel_internal_key_previous[0].key_id == aws_kms_key.ssm.key_id
    error_message = "laravel-internal-key-previous must be created as a SecureString on the CMK when set"
  }

  assert {
    condition     = length(aws_ssm_parameter.internal_api_key) == 1 && aws_ssm_parameter.internal_api_key[0].name == "/flylive-audio-production/internal-api-key" && aws_ssm_parameter.internal_api_key[0].type == "SecureString" && aws_ssm_parameter.internal_api_key[0].key_id == aws_kms_key.ssm.key_id
    error_message = "internal-api-key must be created as a SecureString on the CMK when set"
  }

  assert {
    condition     = length(aws_ssm_parameter.internal_api_key_previous) == 1 && aws_ssm_parameter.internal_api_key_previous[0].name == "/flylive-audio-production/internal-api-key-previous" && aws_ssm_parameter.internal_api_key_previous[0].type == "SecureString" && aws_ssm_parameter.internal_api_key_previous[0].key_id == aws_kms_key.ssm.key_id
    error_message = "internal-api-key-previous must be created as a SecureString on the CMK when set"
  }
}

# -----------------------------------------------------------------------------
# kms:Decrypt is granted to the shared EC2 role, scoped to exactly this
# region's CMK ARN (not a wildcard), and the policy name is region-qualified
# so two enabled regions never collide on the same role (see comment above
# aws_iam_role_policy.ssm_kms_decrypt in modules/ssm/main.tf).
# -----------------------------------------------------------------------------
run "kms_decrypt_grant_is_scoped_to_this_key_and_region_qualified" {
  command = plan

  module {
    source = "./modules/ssm"
  }

  assert {
    condition     = aws_iam_role_policy.ssm_kms_decrypt.role == "flylive-audio-production-ec2-role"
    error_message = "kms:Decrypt grant must attach to the shared EC2 instance role"
  }

  assert {
    condition     = aws_iam_role_policy.ssm_kms_decrypt.name == "flylive-audio-production-ssm-kms-decrypt-ap-south-1"
    error_message = "kms:Decrypt policy name must be region-qualified to avoid colliding across enabled regions"
  }

  assert {
    condition     = strcontains(aws_iam_role_policy.ssm_kms_decrypt.policy, "kms:Decrypt")
    error_message = "Policy must grant kms:Decrypt"
  }

  assert {
    condition     = !strcontains(aws_iam_role_policy.ssm_kms_decrypt.policy, "\"Resource\":\"*\"")
    error_message = "kms:Decrypt must be scoped to the specific key ARN, not a wildcard"
  }
}

# -----------------------------------------------------------------------------
# ticket 39 — per-instance DNS + TLS SSM parameters. Default (every new var
# unset/empty) must create NOTHING: not the cloudflare-api-token parameter,
# not any of the three TLS parameters — the true no-op the ship-inert rule
# requires (AC #1/#4), not merely "unused until flipped".
# -----------------------------------------------------------------------------
run "ticket_39_creates_no_dns_or_tls_parameters_when_unset" {
  command = plan

  module {
    source = "./modules/ssm"
  }

  assert {
    condition     = length(aws_ssm_parameter.cloudflare_api_token) == 0
    error_message = "cloudflare-api-token SSM parameter must not exist while manage_instance_dns is unset (default false)"
  }

  assert {
    condition     = length(aws_ssm_parameter.tls_certificate) == 0 && length(aws_ssm_parameter.tls_private_key) == 0 && length(aws_ssm_parameter.tls_chain) == 0
    error_message = "No TLS SSM parameter may exist while the cert/key/chain vars are unset — proves the terminator fails OPEN with zero SSM footprint, not just a runtime skip"
  }
}

# -----------------------------------------------------------------------------
# ticket 39 — flipping manage_instance_dns / supplying a cert creates exactly
# the parameters that gate implies, on the SAME customer-managed key as every
# other MSAB secret, and the optional chain stays independently gated.
# -----------------------------------------------------------------------------
run "ticket_39_creates_dns_and_tls_parameters_when_set" {
  command = plan

  module {
    source = "./modules/ssm"
  }

  variables {
    manage_instance_dns      = true
    cloudflare_api_token     = "test-cloudflare-api-token"
    instance_tls_certificate = "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----"
    instance_tls_private_key = "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----"
  }

  assert {
    condition     = length(aws_ssm_parameter.cloudflare_api_token) == 1 && aws_ssm_parameter.cloudflare_api_token[0].key_id == aws_kms_key.ssm.key_id
    error_message = "cloudflare-api-token must be created, encrypted with this region's customer-managed key, when manage_instance_dns = true"
  }

  assert {
    condition     = length(aws_ssm_parameter.tls_certificate) == 1 && aws_ssm_parameter.tls_certificate[0].key_id == aws_kms_key.ssm.key_id && length(aws_ssm_parameter.tls_private_key) == 1
    error_message = "tls-certificate and tls-private-key SSM parameters must be created (on the CMK) once a cert/key is actually supplied"
  }

  assert {
    condition     = length(aws_ssm_parameter.tls_chain) == 0
    error_message = "tls-chain must stay absent when no chain value was supplied — it is independently optional, not bundled with the cert"
  }
}
