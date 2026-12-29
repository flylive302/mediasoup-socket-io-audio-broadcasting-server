# Region composite module — variables
# One instance of this module = one complete MSAB region (networking, redis,
# ssl, loadbalancer, ssm, cloudwatch, autoscaling).

variable "region_name" {
  description = "Short region name used in tags/keys (mumbai | frankfurt | singapore)"
  type        = string
}

variable "aws_region" {
  description = "AWS region id this module's provider points at (e.g. ap-south-1)"
  type        = string
}

variable "vpc_cidr" {
  description = "VPC CIDR for this region+environment — from the ticket-11 allocation table; one-way once applied"
  type        = string
}

variable "project_name" { type = string }
variable "environment" { type = string }
variable "app_port" { type = number }
variable "rtc_min_port" { type = number }
variable "rtc_max_port" { type = number }
variable "cascade_ports_open" { type = bool }
variable "cascade_enabled" { type = bool }
variable "affinity_enabled" { type = bool }

variable "redis_node_type" { type = string }

# --- Durable/cache store split (aws-platform-build/21) ---
variable "redis_durable_node_type" {
  description = "Node type for the DURABLE store (its own memory ceiling, distinct from the cache store's). null = same as redis_node_type."
  type        = string
  default     = null
}

variable "redis_durable_snapshot_retention_days" {
  description = "Automated snapshot retention for the durable store. Must be > 0 — its snapshots are the only backup of the in-flight money queue."
  type        = number
  default     = 7

  validation {
    condition     = var.redis_durable_snapshot_retention_days > 0
    error_message = "The durable store must keep snapshots (aws-platform-build/21 AC): retention must be > 0."
  }
}

variable "redis_durable_snapshot_window" {
  description = "Daily UTC snapshot window for the durable store (default 21:00-22:00 UTC ≈ 02:00-03:00 PKT, off-peak for the Pakistan-centric audience)."
  type        = string
  default     = "21:00-22:00"
}

# --- Sizing/HA profile per store (aws-production/01) ---
# Defaults reproduce the pre-ticket module literals: production sets none of
# these and plans unchanged. The durable vars are null = "same as cache store".

variable "redis_num_cache_clusters" {
  description = "Nodes in the CACHE replication group. 2 = HA pair (production); 1 = single node (staging)."
  type        = number
  default     = 2
}

variable "redis_automatic_failover" {
  description = "Automatic failover on the CACHE store. Requires redis_num_cache_clusters >= 2."
  type        = bool
  default     = true
}

variable "redis_multi_az" {
  description = "Multi-AZ on the CACHE store. Requires redis_automatic_failover."
  type        = bool
  default     = true
}

variable "redis_durable_num_cache_clusters" {
  description = "Nodes in the DURABLE replication group. null = same as the cache store."
  type        = number
  default     = null
}

variable "redis_durable_automatic_failover" {
  description = "Automatic failover on the DURABLE store. null = same as the cache store."
  type        = bool
  default     = null
}

variable "redis_durable_multi_az" {
  description = "Multi-AZ on the DURABLE store. null = same as the cache store."
  type        = bool
  default     = null
}
variable "redis_auth_token" {
  type      = string
  sensitive = true
}

variable "audio_domain" { type = string }
variable "cloudflare_zone_id" { type = string }

variable "caa_records_override" {
  description = "TEST SEAM — see modules/ssl/variables.tf. null = query Cloudflare (production path). Never set outside tests."
  type = list(object({
    tag   = string
    value = string
  }))
  default = null
}
variable "instance_type" { type = string }
variable "instance_architecture" { type = string }
variable "ssh_public_key_path" { type = string }
variable "instance_profile_name" { type = string }

# Ticket 16: the shared EC2 IAM role name, forwarded to modules/ssm so it can
# attach a kms:Decrypt grant (scoped to this region's own CMK) to the same
# role instance_profile_name above belongs to. Not sourced inside modules/iam
# itself — that would require modules/iam to depend on this region's ssm
# output for the key ARN, which cycles back against this module's existing
# dependency on modules/iam for instance_profile_name.
variable "iam_role_name" { type = string }
variable "ecr_repo_url" { type = string }

# Ticket 32: the alerting SNS topic is created once, globally (modules/alerting)
# — see that module's header for why. This region forwards the ARN into its
# own cloudwatch and autoscaling modules rather than creating its own topic.
variable "alerts_topic_arn" { type = string }

variable "laravel_internal_key" {
  type      = string
  sensitive = true
}
variable "jwt_secret" {
  type      = string
  sensitive = true
}
# Rotation overlap — see the root variables.tf comment. "" = no rotation, and
# the SSM parameter is then not created at all.
variable "jwt_secret_previous" {
  type      = string
  sensitive = true
  default   = ""
}
# Same rotation-overlap pattern, secrets-repo-cleanup ticket 03.
variable "laravel_internal_key_previous" {
  type      = string
  sensitive = true
  default   = ""
}
variable "internal_api_key" {
  type      = string
  sensitive = true
  default   = ""
}
variable "internal_api_key_previous" {
  type      = string
  sensitive = true
  default   = ""
}
variable "session_secret" {
  type      = string
  sensitive = true
}
variable "cloudflare_turn_api_key" {
  type      = string
  sensitive = true
}
variable "cloudflare_turn_key_id" { type = string }

variable "cors_origins" { type = string }
variable "laravel_api_url" { type = string }

# msab-events FIFO queue URL (global module.queues) → the instance's SQS
# consumer. Defaulted to "" so the consumer stays inert unless the root module
# passes a real queue; see modules/autoscaling/variables.tf for the full rule.
variable "event_queue_url" {
  type    = string
  default = ""
}

# Sentry DSN → instance env. Defaulted "" (Sentry off) — same inert-when-empty
# contract as event_queue_url above.
variable "sentry_dsn" {
  type    = string
  default = ""
}

# ticket 28 step 13 — HTTP ingest retirement switch. Default true (ships
# inert), same pass-through contract as event_queue_url/sentry_dsn above.
variable "event_http_ingest_enabled" {
  type    = bool
  default = true
}

variable "jwt_max_age_seconds" { type = number }
variable "gift_allow_self_send" { type = bool }
variable "lucky_number_enabled" { type = bool }
variable "video_player_enabled" { type = bool }
variable "gift_flush_partitions" { type = number }
variable "gift_pending_ttl_ms" { type = number }
variable "laravel_api_timeout_ms" { type = number }
variable "ice_stun_urls" { type = string }

variable "room_broadcast_threshold_up" { type = number }
variable "room_broadcast_threshold_down" { type = number }

variable "broadcast_hls_enabled" { type = bool }
variable "hls_r2_endpoint" { type = string }
variable "hls_r2_bucket" { type = string }
variable "hls_public_base_url" { type = string }
variable "hls_r2_access_key_id" {
  type      = string
  sensitive = true
}
variable "hls_r2_secret_access_key" {
  type      = string
  sensitive = true
}

variable "livestream_video_enabled" { type = bool }
variable "livestream_hls_enabled" { type = bool }
variable "livestream_webrtc_viewer_limit" { type = number }

variable "network_out_alarm_bytes_per_day" { type = number }

variable "image_tag" {
  description = "Pinned image tag (sha-<commit8>) forwarded to the autoscaling module. Never \"latest\"."
  type        = string
}

# Fixed-size fleet — one number, wired to the ASG's min = max = desired (ticket 18).
variable "fleet_size" { type = number }

# --- Loadgen scrape access (aws-production/08) ---
# Forwarded straight through to modules/networking — see that module's
# variables.tf for why this is TWO variables (a static bool for for_each, the
# id used only as an attribute value). Defaults match networking's so the
# frankfurt/singapore call sites (which never pass these) are unaffected.
variable "loadgen_ingress_enabled" {
  description = "Static (plan-known) flag gating the msab SG's port-9100 ingress-from-loadgen rule. See modules/networking/variables.tf."
  type        = bool
  default     = false
}

variable "loadgen_security_group_id" {
  description = "The loadgen module's security group id, used only as the port-9100 ingress rule's source. See modules/networking/variables.tf."
  type        = string
  default     = ""
}

variable "manage_audio_dns" {
  description = "Create the audio_domain → NLB CNAME. ⛔ false in production until the ticket-28 cutover: the name is a LIVE A-record to Vultr, and creating this CNAME is the DNS flip."
  type        = bool
  default     = true
}

# --- Per-instance DNS + TLS (ticket 39) — see root variables.tf for the full design note ---
variable "manage_instance_dns" {
  description = "Gates per-instance DNS self-registration (user-data), the security-group 443 ingress rule, and the instance's Cloudflare API token SSM parameter. Default false = inert."
  type        = bool
  default     = false
}

variable "instance_tls_certificate" {
  description = "PEM certificate (Cloudflare Origin CA) for the per-instance TLS terminator. Empty (default) = terminator skipped, fails OPEN."
  type        = string
  sensitive   = true
  default     = ""
}

variable "instance_tls_private_key" {
  description = "PEM private key matching instance_tls_certificate."
  type        = string
  sensitive   = true
  default     = ""
}

variable "instance_tls_chain" {
  description = "Optional PEM certificate chain for instance_tls_certificate."
  type        = string
  sensitive   = true
  default     = ""
}

variable "cloudflare_api_token" {
  description = "Cloudflare API token — reused (ticket 39) to seed the instance's SSM cloudflare-api-token parameter, only when manage_instance_dns = true. Same token already used by the root cloudflare provider for ACM validation / the regional CNAME."
  type        = string
  sensitive   = true
  default     = ""
}
