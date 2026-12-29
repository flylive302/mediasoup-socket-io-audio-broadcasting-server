# =============================================================================
# FlyLive Audio Server — Terraform Variables
# =============================================================================

variable "project_name" {
  description = "Project name used for resource naming and tagging"
  type        = string
  default     = "flylive-audio"
}

variable "github_deploy_environment" {
  description = "GitHub deployment environment (repo Settings → Environments) whose approved jobs may assume the OIDC deploy role — set per tfvars so staging and production runs can only assume their own role (ticket 12)"
  type        = string
  default     = "aws-production"
}

variable "environment" {
  # ⚠️ This description used to read "Resource names are isolated by AWS account,
  # not this value." That was a leftover from a two-account design and became
  # FALSE with ADR 0028, which puts both environments in ONE account keyed by
  # state file. Ticket 31 (decision D3) inverted it: names are qualified BY this
  # value, and each module derives `local.env_prefix` from it.
  description = "Deployment environment. Resource names are qualified BY this value — every module builds local.env_prefix = \"$${var.project_name}-$${var.environment}\" so staging and production can coexist in the single AWS account of ADR 0028. Two deliberate exceptions are account-global-shared and stay env-neutral (decision D2): the ECR repository + its lifecycle policy, and the GitHub OIDC identity provider. Also sets the Environment tag for cost allocation."
  type        = string
  default     = "production"

  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment must be \"staging\" or \"production\"."
  }
}

variable "cors_origins" {
  # Every legitimate client is WebView-backed and MUST be listed here or MSAB's
  # auth middleware (F-63) refuses the socket handshake server-side: the web
  # frontend origins PLUS the Capacitor native shell — Android WebView reports
  # Origin: https://localhost, iOS reports capacitor://localhost. Dropping the
  # capacitor origins takes every mobile client off audio (probe-verified
  # against the live fleets, 2026-08-18).
  description = "Comma-separated CORS origins the MSAB app accepts (web frontend + Capacitor WebView origins). Staging overrides the web origins with https://app.staging.flyliveapp.com."
  type        = string
  default     = "https://flyliveapp.com,https://app.flyliveapp.com,https://localhost,capacitor://localhost"
}

variable "laravel_api_url" {
  description = "Base URL the MSAB instances use to reach the Laravel backend. Staging overrides with the staging app origin."
  type        = string
  default     = "https://app.flyliveapp.com"
}

variable "image_tag" {
  description = "Pinned image tag (sha-<commit8> from the CI run that built it). Never \"latest\" — a cold-restore or instance replacement must always launch the exact staged/verified image."
  type        = string

  validation {
    condition     = var.image_tag != "" && var.image_tag != "latest"
    error_message = "image_tag must be a pinned sha-<commit8> tag, not empty or \"latest\"."
  }
}

variable "fleet_size" {
  description = <<-EOT
    MSAB instances per enabled region. ONE number on purpose — it drives the ASG's
    min_size, max_size AND desired_capacity, so the fleet is structurally fixed-size
    (ticket 18 AC #2; the fixed-size decision is ticket 06). It replaces the old
    min_instances / desired_instances / max_instances trio, which could silently drift
    into an elastic fleet by editing one of the three.

    🔴 Quota truth, OBSERVED 2026-08-12 in account 505307260926 / ap-south-1 — this block
    previously said 16 vCPU and "ticket 02's increase is FILED". BOTH WERE WRONG:

      L-1216C47A applied value = 5   (AWS default = 5, utilization 0)
      Quota request history    = "No requests found"

    fleet_size × instance vCPU must fit that quota. At c7i.xlarge (4 vCPU) the real ceiling
    is ONE instance — so this variable's own default of 2 (8 vCPU) does NOT currently fit,
    and an apply will fail at launch with VcpuLimitExceeded rather than at plan.

    The 2026-08-10 filing was almost certainly made against the OLD account 200810847703,
    which was closed the same day ticket 01 stood up this one; it did not carry over.
    Operator decision 2026-08-12: generate real usage FIRST (AWS is reluctant to grant
    increases to an unused account), then file. Set fleet_size = 1 until granted.

    The final number comes from ticket 35's saturation curve; keep this comment truthful to
    the quota actually in force, and re-read the console rather than trusting this text.
  EOT
  type        = number
  default     = 2
}

variable "aws_region" {
  description = "AWS region to deploy into"
  type        = string
  default     = "ap-south-1"
}

variable "instance_type" {
  description = "EC2 instance type (CPU-optimized recommended for MediaSoup)"
  type        = string
  default     = "c7i.xlarge"
}

variable "instance_architecture" {
  description = <<-EOT
    CPU architecture for the AMI + container image: "amd64" (x86_64, default) or "arm64" (Graviton).
    Must match instance_type: c7i/c7g => amd64, c8g => arm64. Default keeps today's amd64 AMI.
    Flip to arm64 only after a multi-arch MSAB image is published + staging-validated (realtime-06 HITL).
  EOT
  type        = string
  default     = "amd64"

  validation {
    condition     = contains(["amd64", "arm64"], var.instance_architecture)
    error_message = "instance_architecture must be \"amd64\" or \"arm64\"."
  }
}

variable "ssh_public_key_path" {
  description = "Path to SSH public key for EC2 access"
  type        = string
  default     = "~/.ssh/id_ed25519.pub"
}

variable "redis_node_type" {
  description = "ElastiCache node type for the CACHE store (evict-freely; rate limits, presence, socket.io pub/sub)"
  type        = string
  default     = "cache.r7g.large"
}

variable "redis_durable_node_type" {
  description = "ElastiCache node type for the DURABLE store (noeviction + snapshots; money queue, room/seat/block state). Its node size IS its memory ceiling. null = same as redis_node_type."
  type        = string
  default     = null
}

variable "redis_durable_snapshot_retention_days" {
  description = "Automated snapshot retention (days) for the durable store. Must be > 0 (aws-platform-build/21)."
  type        = number
  default     = 7

  validation {
    condition     = var.redis_durable_snapshot_retention_days > 0
    error_message = "The durable store must keep snapshots (aws-platform-build/21): retention must be > 0 — its snapshots are the only backup of the in-flight money queue."
  }
}

variable "redis_durable_snapshot_window" {
  description = "Daily UTC snapshot window for the durable store (21:00-22:00 UTC ≈ 02:00-03:00 PKT off-peak)"
  type        = string
  default     = "21:00-22:00"
}

# --- Sizing/HA profile per store (aws-production/01) ---
# ⛔ Production must never set these: the defaults ARE the pre-ticket literals,
# which is what keeps `plan -var-file=prod.tfvars` diff-free. Staging turns them
# down in staging.tfvars (~$650/mo → ~$40/mo). Bad combinations (failover on a
# single node, multi-AZ without failover) fail at PLAN via preconditions in
# modules/redis/main.tf.

variable "redis_num_cache_clusters" {
  description = "Nodes in the CACHE replication group. 2 = primary + replica in another AZ (production); 1 = single node, no HA (staging)."
  type        = number
  default     = 2
}

variable "redis_automatic_failover" {
  description = "Automatic failover on the CACHE store. Requires redis_num_cache_clusters >= 2."
  type        = bool
  default     = true

  validation {
    condition     = !var.redis_automatic_failover || var.redis_num_cache_clusters >= 2
    error_message = "redis_automatic_failover requires redis_num_cache_clusters >= 2 — a single-node replication group has nothing to fail over to."
  }
}

variable "redis_multi_az" {
  description = "Multi-AZ on the CACHE store. Requires redis_automatic_failover."
  type        = bool
  default     = true

  validation {
    condition     = !var.redis_multi_az || var.redis_automatic_failover
    error_message = "redis_multi_az requires redis_automatic_failover — AWS rejects multi-AZ without failover."
  }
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

  validation {
    condition = !coalesce(var.redis_durable_automatic_failover, var.redis_automatic_failover, false) || (
      var.redis_durable_num_cache_clusters != null ? var.redis_durable_num_cache_clusters : var.redis_num_cache_clusters
    ) >= 2
    error_message = "The durable store's automatic failover requires >= 2 nodes (redis_durable_num_cache_clusters, or redis_num_cache_clusters when it is null)."
  }
}

variable "redis_durable_multi_az" {
  description = "Multi-AZ on the DURABLE store. null = same as the cache store."
  type        = bool
  default     = null

  validation {
    condition = !coalesce(var.redis_durable_multi_az, var.redis_multi_az, false) || coalesce(
      var.redis_durable_automatic_failover, var.redis_automatic_failover, false
    )
    error_message = "The durable store's multi-AZ requires its automatic failover — AWS rejects multi-AZ without failover."
  }
}

variable "redis_auth_token" {
  description = "AUTH token for ElastiCache Redis (16-128 chars, no @, /, or quotes)"
  type        = string
  sensitive   = true
}

variable "app_port" {
  description = "Application HTTP/WebSocket port"
  type        = number
  default     = 3030
}

variable "rtc_min_port" {
  description = "Minimum WebRTC UDP port"
  type        = number
  default     = 10000
}

variable "rtc_max_port" {
  description = <<-EOT
    Last WebRTC port (ticket 11). The app binds ONE shared UDP+TCP port per
    mediasoup worker (WebRtcServer: rtc_min_port + worker index) — not one per
    user — so 64 ports covers a 32-vCPU instance with headroom. Was 59999
    (50,000 ports) on Vultr; that width was never used. The app crashes loudly
    if the shared-port mode fails, so the firewalled per-transport fallback can
    never engage silently (worker.manager.ts).
  EOT
  type        = number
  default     = 10063
}

variable "enabled_regions" {
  description = <<-EOT
    Regions that actually render resources (ticket 11, operator decision
    2026-08-10): Mumbai-only at launch; Frankfurt/Singapore stay defined in
    code but OFF until deliberately enabled. Must include "mumbai" — it hosts
    the global resources' home region (state, ECR, SNS).
  EOT
  type        = set(string)
  default     = ["mumbai"]

  validation {
    condition     = alltrue([for r in var.enabled_regions : contains(["mumbai", "frankfurt", "singapore"], r)]) && contains(var.enabled_regions, "mumbai")
    error_message = "enabled_regions must be a subset of {mumbai, frankfurt, singapore} and must include mumbai."
  }
}

variable "cascade_enabled" {
  description = "Enable the SFU cascade relay in the MSAB app (CASCADE_ENABLED). Cascade pipes audio between instances when a room spans them — required until room affinity (affinity epic) is attested live."
  type        = bool
  default     = true
}

variable "affinity_enabled" {
  description = "Operator attestation that room affinity is live (AFFINITY_ENABLED): every speaker of a room lands on its pinned instance (Laravel REALTIME_INSTANCE_PINNING_ENABLED=true + drain re-pin observed). MSAB refuses to boot with cascade_enabled=false unless this is true (config/index.ts boot rail). Ships inert: default false. aws-production 24."
  type        = bool
  default     = false

  validation {
    condition     = var.cascade_enabled || var.affinity_enabled
    error_message = "cascade_enabled=false requires affinity_enabled=true — without cascade AND without affinity, sockets landing off-origin get hard join failures. The MSAB boot rail would refuse to start every instance; fail the plan instead of the fleet."
  }
}

variable "cascade_ports_open" {
  description = "Open UDP 40000-49999 (cascade plainTransport range) to the internet. Must stay true while cascade_enabled=true: cascade uses instance PUBLIC IPs even between two instances in the same region. Close only when cascade is retired."
  type        = bool
  default     = true

  validation {
    condition     = var.cascade_ports_open || !var.cascade_enabled
    error_message = "cascade_enabled=true requires cascade_ports_open=true — cascade audio between instances (same region included) arrives on UDP 40000-49999 from public IPs; closing the ports while cascade is on silently breaks multi-instance rooms."
  }
}

variable "audio_domain" {
  description = "Domain for the audio server"
  type        = string
  default     = "audio.flyliveapp.com"
}

# --- Cloudflare (DNS zone hosting audio_domain — used for unattended ACM validation) ---
variable "cloudflare_api_token" {
  description = "Cloudflare API token (DNS Read + DNS Write on the audio_domain zone) — used to create ACM DNS validation records and read CAA records for the pre-issuance check"
  type        = string
  sensitive   = true
}

variable "cloudflare_zone_id" {
  description = "Cloudflare zone ID for the zone hosting audio_domain"
  type        = string
}

variable "caa_records_override" {
  description = <<-EOT
    TEST SEAM — substitutes the live Cloudflare CAA lookup in offline
    terraform tests (see modules/ssl/variables.tf for why: the provider's
    nested cloudflare_dns_records result schema cannot be mocked). null =
    query Cloudflare (the production path — default everywhere outside
    tests). Never set this outside tests.
  EOT
  type = list(object({
    tag   = string
    value = string
  }))
  default = null
}

# Secrets — passed via environment variables (TF_VAR_*) or terraform.tfvars
variable "laravel_internal_key" {
  description = "Shared secret key for Laravel API authentication"
  type        = string
  sensitive   = true
}

variable "jwt_secret" {
  description = "JWT secret shared with Laravel backend"
  type        = string
  sensitive   = true
}

# --- Secret-rotation overlap (ported from terraform-vultr, ticket 28) ---------
# Comma-separated OUTGOING secrets that MSAB keeps ACCEPTING while a rotation is
# in flight (src/auth/jwtValidator.ts builds its candidate list from
# JWT_SECRET + JWT_SECRET_PREVIOUS). Laravel flips its signing key the instant
# its console edit lands; this fleet takes a drain-gated instance refresh to
# pick the new value up out of SSM. Without an overlap, every token minted in
# that gap is rejected and the user is thrown off audio — i.e. a JWT rotation
# on AWS would be a full audio outage.
#
# The Vultr tree has had this since the secrets-rotation epic; the AWS tree did
# NOT, which is why it is being added before the cutover rather than after.
#
# Default "" = no rotation in progress; the SSM parameter is not created at all
# and boot behaviour is byte-identical to a single key. Reset to "" once a roll
# completes — while set, the old secret still verifies.
variable "jwt_secret_previous" {
  description = "Rotation overlap for jwt_secret. Comma-separated. Empty outside a rotation."
  type        = string
  sensitive   = true
  default     = ""
}

# --- Same rotation-overlap pattern for laravel_internal_key / internal_api_key
# (secrets-repo-cleanup ticket 03). Ticket 03 also SPLITS internal_api_key out
# from laravel_internal_key: today MSAB's INTERNAL_API_KEY reuses
# laravel_internal_key's value (see modules/autoscaling/user-data.sh). Setting
# internal_api_key gives it a distinct value; leaving it "" (the default)
# keeps today's behaviour — user-data.sh falls back to the shared key.
# Defaults "" = no rotation in progress / no split yet; ship inert.
variable "laravel_internal_key_previous" {
  description = "Rotation overlap for laravel_internal_key. Comma-separated. Empty outside a rotation."
  type        = string
  sensitive   = true
  default     = ""
}

variable "internal_api_key" {
  description = "Distinct MSAB instance-to-instance (cascade) key. Empty falls back to laravel_internal_key (today's behaviour, secrets-repo-cleanup ticket 03)."
  type        = string
  sensitive   = true
  default     = ""
}

variable "internal_api_key_previous" {
  description = "Rotation overlap for internal_api_key. Comma-separated. Empty outside a rotation."
  type        = string
  sensitive   = true
  default     = ""
}

variable "session_secret" {
  description = "Express session secret"
  type        = string
  sensitive   = true
  default     = ""
}

# Cloudflare Realtime TURN (for WebRTC relay)
variable "cloudflare_turn_api_key" {
  description = "Cloudflare Realtime TURN API bearer token — server fetches short-lived credentials dynamically"
  type        = string
  sensitive   = true
  default     = ""
}

variable "cloudflare_turn_key_id" {
  description = "Cloudflare Realtime TURN key ID (the short hex in the API URL)"
  type        = string
  default     = ""
}

# --- realtime-08 broadcast flip thresholds ---
# Default 1500/1000. Lower (e.g. 2/1) in prod.tfvars to force a flip for a smoke
# test on a region without 1,500 real Listeners, then restore.
variable "room_broadcast_threshold_up" {
  description = "Listener count at/above which a Room flips to broadcast mode"
  type        = number
  default     = 1500
}

variable "room_broadcast_threshold_down" {
  description = "Listener count at/below which a Room flips back to interactive mode"
  type        = number
  default     = 1000
}

# --- realtime-09 broadcast HLS tier ---
# Disabled by default. When true, set all four HLS_R2_* + base URL (the MSAB config
# refine fails boot otherwise). R2 keys are stored as SSM secrets; the rest go into
# the container .env. See docs/issues/realtime/realtime-09-PROVISIONING.md.
variable "broadcast_hls_enabled" {
  description = "Enable the LL-HLS broadcast publish tier (realtime-09)"
  type        = bool
  default     = false
}

variable "hls_r2_endpoint" {
  description = "R2 S3 API endpoint, e.g. https://<acct>.r2.cloudflarestorage.com"
  type        = string
  default     = ""
}

variable "hls_r2_bucket" {
  description = "R2 bucket for live HLS artifacts (e.g. flylive-live-hls)"
  type        = string
  default     = ""
}

variable "hls_public_base_url" {
  description = "Public CDN base for HLS playback (no trailing slash), e.g. https://live.flyliveapp.com"
  type        = string
  default     = ""
}

variable "hls_r2_access_key_id" {
  description = "R2 Object Read/Write access key id for HLS publishing"
  type        = string
  sensitive   = true
  default     = ""
}

variable "hls_r2_secret_access_key" {
  description = "R2 Object Read/Write secret access key for HLS publishing"
  type        = string
  sensitive   = true
  default     = ""
}

variable "livestream_video_enabled" {
  description = "Switches on Video Rooms (LIVESTREAM_VIDEO_ENABLED)"
  type        = bool
  default     = false
}

variable "livestream_hls_enabled" {
  description = "Enable the livestream HLS tier. Shares the HLS_R2_* settings with the broadcast HLS tier, so set those too"
  type        = bool
  default     = false
}

variable "livestream_webrtc_viewer_limit" {
  description = "WebRTC Viewer limit for a livestream. null leaves the app default (300)"
  type        = number
  default     = null

  validation {
    condition     = var.livestream_webrtc_viewer_limit == null ? true : var.livestream_webrtc_viewer_limit >= 1 && floor(var.livestream_webrtc_viewer_limit) == var.livestream_webrtc_viewer_limit
    error_message = "livestream_webrtc_viewer_limit must be null or a whole number >= 1."
  }
}

variable "network_out_alarm_bytes_per_day" {
  description = "Alarm when one region's fleet sends more than this many bytes in a day (spend guard). null creates no alarm"
  type        = number
  default     = null

  validation {
    condition     = var.network_out_alarm_bytes_per_day == null ? true : var.network_out_alarm_bytes_per_day > 0
    error_message = "network_out_alarm_bytes_per_day must be null or > 0."
  }
}

# --- MSAB Application Config ---
# These are non-sensitive app config that gets written to the boot .env file

variable "jwt_max_age_seconds" {
  description = "Maximum JWT age in seconds — must match Laravel's MSAB JWT expiry (services.msab.jwt_expiry_hours)"
  type        = number
  default     = 2592000 # 30 days (720 hours × 3600)
}

variable "gift_allow_self_send" {
  description = "self-gifting 01/03: lets a seated sender gift themselves. Default false = inert."
  type        = bool
  default     = false
}

variable "lucky_number_enabled" {
  description = "lucky-number 01/03: switches on the in-room Lucky Number mini-game (LUCKY_NUMBER_ENABLED). Default false = inert."
  type        = bool
  default     = false
}

variable "video_player_enabled" {
  description = "room-video-player 02: switches on the in-room Room Video (VIDEO_PLAYER_ENABLED). Default false = inert; flip = var change + rolling refresh."
  type        = bool
  default     = false
}

variable "gift_flush_partitions" {
  description = "gift-batch-503 / keep-watching 23: GIFT_FLUSH_PARTITIONS baked into task env so a lost gift:flags Redis hash no longer reverts to 1. Default 1 = today's schema default (inert). Redis hash still wins at runtime."
  type        = number
  default     = 1

  validation {
    condition     = var.gift_flush_partitions >= 1 && var.gift_flush_partitions <= 16
    error_message = "gift_flush_partitions must be between 1 and 16 (src/config/index.ts enforces min(1).max(16))."
  }
}

variable "gift_pending_ttl_ms" {
  description = "gift-batch-503 / keep-watching 23: GIFT_PENDING_TTL_MS baked into task env so a lost gift:flags Redis hash no longer reverts to 30000. Default 30000 = schema default."
  type        = number
  default     = 30000

  validation {
    condition     = var.gift_pending_ttl_ms >= 1000
    error_message = "gift_pending_ttl_ms must be >= 1000 (src/config/index.ts enforces min(1000))."
  }
}

variable "laravel_api_timeout_ms" {
  description = "Timeout for MSAB → Laravel API calls in milliseconds"
  type        = number
  default     = 10000 # 10 seconds
}

variable "ice_stun_urls" {
  description = "Comma-separated STUN server URLs for WebRTC NAT traversal"
  type        = string
  default     = "stun:stun.cloudflare.com:3478,stun:stun.cloudflare.com:53"
}

# Sentry error reporting (env-diff finding, 2026-08-18: Vultr had it, AWS did
# not — an observability blackout on flip day). Empty (default) ships inert:
# the SENTRY_* block is omitted from the rendered env entirely, matching the
# HLS URL-var pattern. SENTRY_RELEASE is always image_tag (the sha-<commit8>
# the sourcemaps were uploaded under), never a separate literal.
variable "sentry_dsn" {
  description = "Sentry DSN for MSAB error reporting. Empty = Sentry disabled (SENTRY_* omitted from the instance env)."
  type        = string
  default     = ""
}

# ticket 28 step 13 — HTTP ingest retirement switch. Default true ships
# INERT: rendered user-data is byte-identical to before this variable existed,
# since the instance env omits EVENT_HTTP_INGEST_ENABLED entirely whenever it
# is true (matching MSAB's own "unset == true" default). Setting it false
# makes MSAB return 410 on POST /api/events — HTTP ingest is retired and the
# SQS queue (var.event_queue_url) is the only transport left standing.
variable "event_http_ingest_enabled" {
  description = "Whether MSAB accepts POST /api/events over HTTP. Default true (ships inert). Set false only after the SQS consumer is confirmed live — this makes MSAB return 410 on the HTTP ingest route."
  type        = bool
  default     = true
}

# --- Alerting (ticket 32) ---
# Empty (default) ships alerting INERT: the global SNS topic (modules/alerting)
# is created, alarms are wired to it, but nobody is subscribed — so nothing
# can page anyone by accident until an operator deliberately sets this.
variable "alert_email" {
  description = "Email address to subscribe to the global alerts SNS topic. Empty = topic exists, no subscriber (ships inert). Setting it requires a manual confirmation click in that inbox before delivery starts (SNS behavior, not a bug)."
  type        = string
  default     = ""
}

# --- Load generator (aws-production/08) ---
# A short-lived, hand-triggered box that runs scripts/load-harness against
# staging — see modules/loadgen and docs/runbooks/msab-loadgen-campaign.md.
variable "loadgen_enabled" {
  description = <<-EOT
    Ships INERT (default false): the loadgen module renders zero resources
    until this is deliberately flipped true. Even then, modules/loadgen gates
    every resource on environment == "staging" too (local.loadgen_enabled), so
    a production apply can never stand this box up no matter how this flag is
    set. Flip true for a campaign (docs/runbooks/msab-loadgen-campaign.md step
    1), flip back to false to tear it down (step 10).
  EOT
  type        = bool
  default     = false
}

variable "loadgen_instance_type" {
  description = "EC2 instance type for the load-generator box — see modules/loadgen/variables.tf's instance_type for why c7i.2xlarge is the default (the harness's real Opus encode/decode fleet needs real CPU)."
  type        = string
  default     = "c7i.2xlarge"
}

variable "loadgen_harness_s3_uri" {
  description = "s3://bucket/key.tgz pointing at a pre-built load-harness tarball. Empty (default) skips delivery — the harness is copied onto the box by hand instead (docs/runbooks/msab-loadgen-campaign.md step 4)."
  type        = string
  default     = ""
}

variable "manage_audio_dns" {
  description = "Create the audio_domain → NLB CNAME in each region. ⛔ Keep false in production until the ticket-28 cutover — audio.flyliveapp.com is a live A-record to Vultr; creating the CNAME IS the flip."
  type        = bool
  default     = true
}

# --- Per-instance DNS + TLS (aws-production ticket 39 — AWS port of MSAB issues 16/36) ---
# ASG instances have no static per-instance terraform resource (ids aren't known until
# launch), so — unlike the audio_domain CNAME above, and unlike Vultr's per-instance
# cloudflare_dns_record.instance for_each over module.compute — the record is
# self-registered from user-data at BOOT, gated by this single var, and best-effort
# de-registered from the ASG terminate lifecycle hook at scale-in. See
# docs/issues/aws-production/39-port-per-instance-dns-and-tls-to-aws.md
# "Implementation notes" for the full design + why.
#
# This SAME var also gates the security-group 443 ingress rule (modules/networking)
# and whether the instance's SSM cloudflare-api-token parameter is created
# (modules/ssm) — one gate, ship-inert by default, per AC #1.
variable "manage_instance_dns" {
  description = "Register (at boot, via Cloudflare API from user-data) a per-instance DNS record `<instance-id>.audio_domain`, open the 443 security-group rule, and provision the instance's Cloudflare API token in SSM. Default false = fully inert: zero DNS records, zero 443 ingress, zero extra SSM parameter, zero API calls, even if apply somehow ran."
  type        = bool
  default     = false
}

# --- Per-instance TLS termination (aws-production ticket 39 — AWS port of MSAB issue 36) ---
# Cloudflare Origin CA cert/key for the instance-local nginx terminator
# (modules/autoscaling/user-data.sh). Delivered via SSM SecureString, fetched at
# boot — NOT rendered directly into user-data (reconsidered per ticket 39; unlike
# Vultr, SSM is available here and keeps the PEM out of the EC2
# DescribeInstanceAttribute user-data surface, behind the SAME KMS-scoped
# kms:Decrypt grant every other MSAB secret already uses). Empty (default) means
# no SSM parameter is created at all — the terminator is skipped, FAILS OPEN, and
# the NLB/:app_port path is completely unaffected. Reuse the SAME cert the
# regional NLB/ACM setup does NOT use (that's ACM-issued) — this is the
# Cloudflare Origin CA material, same as Vultr's lb_ssl_* / SAN already verified
# to cover `*.audio.flyliveapp.com`.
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
