# shellcheck shell=bash disable=SC2034  # constants are read by the scripts that source this file
# Sourced by launch.sh and destroy.sh. Every run-day constant is defined here once;
# the user-data bodies get theirs from render_user_data, never their own copy.

RUN_DAY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARNESS_DIR="$(cd "$RUN_DAY_DIR/.." && pwd)"
REPO_ROOT="$(cd "$HARNESS_DIR/../.." && pwd)"
readonly RUN_DAY_DIR HARNESS_DIR REPO_ROOT

readonly VR03_AWS_PROFILE=flylive-prod
readonly VR03_AWS_REGION=ap-south-1
readonly PURPOSE_TAG=vr03-loadtest
readonly NAME_MSAB="${PURPOSE_TAG}-msab"
readonly NAME_BOTS="${PURPOSE_TAG}-bots"
readonly NAME_SG="${PURPOSE_TAG}-sg"
readonly NAME_KEY="${PURPOSE_TAG}-key"
VR03_AZ="${VR03_AZ:-${VR03_AWS_REGION}a}"
readonly VR03_AZ

readonly MSAB_INSTANCE_TYPE=c7i.xlarge
readonly BOTS_INSTANCE_TYPE=c7i.48xlarge
readonly MSAB_ROOT_GB=40
readonly BOTS_ROOT_GB=40
readonly AMI_SSM_PARAM=/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id
readonly QUOTA_SPOT=L-34B43A08
readonly QUOTA_ON_DEMAND=L-1216C47A
readonly SSH_USER=ubuntu

readonly MSAB_PORT=3030
readonly MEDIASOUP_NUM_WORKERS=3
readonly MEDIASOUP_RTC_MIN_PORT=10000
# Same as terraform var.rtc_max_port: the worker port pool also feeds pipeToRouter
# transports, so it must stay wider than the 3 WebRtcServer ports.
readonly MEDIASOUP_RTC_MAX_PORT=10063
readonly NODE_EXPORTER_PORT=9100
readonly PROMETHEUS_PORT=9090
readonly REDIS_PORT=6379
readonly SCRAPE_INTERVAL=5s
readonly HARNESS_PLACEHOLDER_HOST=PATCH-ME-ON-BOX
# video-queries.mjs reads MSAB host CPU as avg over EVERY node_exporter series with
# region=<config.target.region>; the bot box under that label would be averaged in.
readonly BOTS_NODE_REGION_LABEL=loadgen-bots

readonly IMAGE_REPO=flylive-msab
readonly IMAGE_TAG_PREFIX=loadtest-vr03-
readonly IMAGE_COMMIT_LABEL=vr03.commit
# Production mode needs TURN keys; with dummy ones every transport would wait on this API.
readonly TURN_API_HOST=rtc.live.cloudflare.com
readonly SPIKE_MARKER_FILE=src/domains/media/room-media-profile.ts
readonly MSAB_CONTAINER=msab
readonly REDIS_CONTAINER=redis
readonly REDIS_IMAGE=redis:7-alpine
# src/laravel-stub.mjs runs on the MSAB box (host network) and answers MSAB's Laravel calls.
# One source for the port: the stub's own default, which run-video.mjs also uses.
LARAVEL_STUB_PORT="$(grep -oE 'DEFAULT_STUB_PORT = [0-9]+' "$HARNESS_DIR/src/laravel-stub.mjs" | grep -oE '[0-9]+')"
readonly LARAVEL_STUB_PORT
readonly LARAVEL_STUB_URL=http://127.0.0.1:$LARAVEL_STUB_PORT
readonly LARAVEL_STUB_CONTAINER=laravel-stub

readonly DOCKER_CE_VERSION=5:29.10.2-1~ubuntu.24.04~noble
readonly NODE_VERSION=22.24.0
readonly NODE_SHA256=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
readonly PROMETHEUS_VERSION=2.55.1
readonly PROMETHEUS_SHA256=19700bdd42ec31ee162e4079ebda4cd0a44432df4daa637141bdbea4b1cd8927
readonly NODE_EXPORTER_VERSION=1.13.1
readonly NODE_EXPORTER_SHA256=5c00c5234f1ee45900b25539a5a0ab82146a098c15c16a4ec3bc855b597a6477

readonly BOX_STATE_DIR=/var/lib/vr03
readonly BOX_USER_DATA_LOG=/var/log/vr03-user-data.log
readonly BOX_MSAB_ENV_DIR=/opt/vr03
readonly BOX_MSAB_ENV="$BOX_MSAB_ENV_DIR/msab.env"
readonly BOX_PROM_KEY=/etc/prometheus/internal.key
readonly BOX_PROM_CONFIG=/etc/prometheus/prometheus.yml
readonly BOX_HARNESS_DIR=load-harness
readonly BOX_HARNESS_ENV=vr03.env

readonly STATE_DIR="$HARNESS_DIR/runs/run-day"
readonly STATE_FILE="$STATE_DIR/state.env"
readonly PEM="$STATE_DIR/${PURPOSE_TAG}.pem"
readonly KNOWN_HOSTS="$STATE_DIR/known_hosts"
readonly JWT_SECRET_FILE="$STATE_DIR/jwt.secret"
readonly INTERNAL_KEY_FILE="$STATE_DIR/internal.key"
readonly TAG_FILTER="Name=tag:Purpose,Values=${PURPOSE_TAG}"

shopt -s inherit_errexit

die() { echo "ERROR: $*" >&2; exit 1; }
log() { echo "-- $*" >&2; }
proof() { echo "PROOF $*"; }

if [[ -n "${AWS_PROFILE:-}" && "$AWS_PROFILE" != "$VR03_AWS_PROFILE" ]]; then
  die "AWS_PROFILE=$AWS_PROFILE; the run day only runs as $VR03_AWS_PROFILE. Unset it or set it to $VR03_AWS_PROFILE."
fi
for _region_var in AWS_REGION AWS_DEFAULT_REGION; do
  if [[ -n "${!_region_var:-}" && "${!_region_var}" != "$VR03_AWS_REGION" ]]; then
    die "$_region_var=${!_region_var}; the run day only runs in $VR03_AWS_REGION."
  fi
done
unset _region_var
export AWS_PROFILE="$VR03_AWS_PROFILE" AWS_REGION="$VR03_AWS_REGION" AWS_DEFAULT_REGION="$VR03_AWS_REGION"
# Stale exported keys shadow the profile (gotchas aws-ops.md, aws login sessions).
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN

awsx() { aws --profile "$AWS_PROFILE" --region "$AWS_REGION" "$@"; }

caller_account() { awsx sts get-caller-identity --query Account --output text; }

# Mutating steps only. The format check runs before any AWS call.
require_confirmed_account() {
  local want="${VR03_CONFIRM_ACCOUNT:-}" got
  [[ "$want" =~ ^[0-9]{12}$ ]] || die "export VR03_CONFIRM_ACCOUNT=<12-digit account id printed by 'launch.sh preflight'> first."
  got="$(caller_account)"
  [[ "$got" == "$want" ]] || die "credentials are for account $got, VR03_CONFIRM_ACCOUNT=$want. Stopping before any change."
  local recorded
  recorded="$(state_get ACCOUNT_ID)"
  if [[ -n "$recorded" && "$recorded" != "$got" ]]; then
    die "state.env was written for account $recorded, credentials are for $got."
  fi
}

require_tools() {
  local t
  for t in "$@"; do command -v "$t" >/dev/null 2>&1 || die "'$t' is not installed."; done
}

assert_tag_value() {
  [[ "$1" =~ ^[A-Za-z0-9_.:/=+@-]+$ ]] || die "tag value '$1' has a character IAM/EC2 tags reject."
}

# tag_spec <resource-type> <Name> -> one --tag-specifications item
tag_spec() {
  assert_tag_value "$PURPOSE_TAG"
  assert_tag_value "$2"
  printf 'ResourceType=%s,Tags=[{Key=Purpose,Value=%s},{Key=Name,Value=%s}]' "$1" "$PURPOSE_TAG" "$2"
}

# Deletion gate: re-reads the Purpose tag of one id straight from EC2.
assert_tagged() {
  local id="$1" value
  [[ -n "$id" ]] || die "assert_tagged: empty id"
  value="$(awsx ec2 describe-tags --filters "Name=resource-id,Values=$id" "Name=key,Values=Purpose" \
    --query 'Tags[0].Value' --output text)"
  [[ "$value" == "$PURPOSE_TAG" ]] || die "$id has Purpose='$value', not '$PURPOSE_TAG'. Refusing to touch it."
}

# Space-separated ids from one describe call; an AWS error stops the script, so a
# failed read can never pass for "0 left".
_tagged_ids() {
  local out
  out="$(awsx "$@" --output text)" || die "AWS read failed: $*"
  tr '\t' '\n' <<<"$out" | { grep -vE '^(None)?$' || true; } | sort -u | tr '\n' ' ' | sed 's/ $//'
}

tagged_instances() { # [state,state,...]
  _tagged_ids ec2 describe-instances --filters "$TAG_FILTER" \
    "Name=instance-state-name,Values=${1:-pending,running,shutting-down,stopping,stopped}" \
    --query 'Reservations[].Instances[].InstanceId'
}
tagged_instance_by_name() { # <Name> -> id of the live instance, empty if none
  local ids
  ids="$(_tagged_ids ec2 describe-instances --filters "$TAG_FILTER" "Name=tag:Name,Values=$1" \
    "Name=instance-state-name,Values=pending,running" --query 'Reservations[].Instances[].InstanceId')"
  [[ "$ids" == *" "* ]] && die "more than one live instance named $1: $ids"
  echo "$ids"
}
tagged_spot_requests() {
  _tagged_ids ec2 describe-spot-instance-requests --filters "$TAG_FILTER" "Name=state,Values=open,active" \
    --query 'SpotInstanceRequests[].SpotInstanceRequestId'
}
tagged_security_groups() {
  _tagged_ids ec2 describe-security-groups --filters "$TAG_FILTER" --query 'SecurityGroups[].GroupId'
}
tagged_volumes() {
  _tagged_ids ec2 describe-volumes --filters "$TAG_FILTER" --query 'Volumes[].VolumeId'
}
tagged_key_pairs() {
  _tagged_ids ec2 describe-key-pairs --filters "$TAG_FILTER" --query 'KeyPairs[].KeyPairId'
}
tagged_network_interfaces() {
  _tagged_ids ec2 describe-network-interfaces --filters "$TAG_FILTER" --query 'NetworkInterfaces[].NetworkInterfaceId'
}
count_words() { if [[ -z "$1" ]]; then echo 0; else wc -w <<<"$1" | tr -d ' '; fi; }

# "<type> <count>" per tagged resource type: the set destroy.sh must prove empty.
tagged_counts() {
  local instances spots sgs volumes keys enis
  instances="$(tagged_instances)" || exit 1
  spots="$(tagged_spot_requests)" || exit 1
  sgs="$(tagged_security_groups)" || exit 1
  volumes="$(tagged_volumes)" || exit 1
  keys="$(tagged_key_pairs)" || exit 1
  enis="$(tagged_network_interfaces)" || exit 1
  echo "instances_not_terminated $(count_words "$instances")"
  echo "spot_requests_open_active $(count_words "$spots")"
  echo "security_groups $(count_words "$sgs")"
  echo "volumes $(count_words "$volumes")"
  echo "key_pairs $(count_words "$keys")"
  echo "network_interfaces $(count_words "$enis")"
}

ensure_state_dir() { mkdir -p "$STATE_DIR"; chmod 700 "$STATE_DIR"; }

state_get() {
  [[ -f "$STATE_FILE" ]] || return 0
  { grep -E "^$1=" "$STATE_FILE" || true; } | tail -n 1 | cut -d= -f2-
}
state_need() {
  local v
  v="$(state_get "$1")"
  [[ -n "$v" ]] || die "state.env has no $1 — run the earlier launch.sh step first."
  echo "$v"
}
state_set() {
  [[ "$2" =~ ^[A-Za-z0-9._:/-]*$ ]] || die "state value for $1 has unexpected characters."
  ensure_state_dir
  local tmp="$STATE_FILE.tmp"
  { [[ -f "$STATE_FILE" ]] && grep -vE "^$1=" "$STATE_FILE" || true; } >"$tmp"
  echo "$1=$2" >>"$tmp"
  mv "$tmp" "$STATE_FILE"
}

ssh_box() { # <public-ip> <remote command...>
  local ip="$1"; shift
  [[ -f "$PEM" ]] || die "no SSH key at $PEM — run 'launch.sh network' first."
  ssh -i "$PEM" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$KNOWN_HOSTS" -o ConnectTimeout=10 -o ServerAliveInterval=30 \
    "$SSH_USER@$ip" "$@"
}
ssh_hint() { # <public-ip>
  echo "ssh -i $PEM -o IdentitiesOnly=yes -o UserKnownHostsFile=$KNOWN_HOSTS $SSH_USER@$1"
}

# render_user_data <body-file> <out-file>: constants header + body. No secrets.
render_user_data() {
  local body="$1" out="$2"
  ensure_state_dir
  {
    echo '#!/bin/bash'
    echo '# Rendered by launch.sh: constants from run-day/lib.sh, then the body file.'
    local v
    for v in BOX_STATE_DIR DOCKER_CE_VERSION REDIS_IMAGE REDIS_CONTAINER REDIS_PORT \
      MEDIASOUP_RTC_MIN_PORT MEDIASOUP_RTC_MAX_PORT NODE_EXPORTER_PORT NODE_EXPORTER_VERSION \
      NODE_EXPORTER_SHA256 NODE_VERSION NODE_SHA256 PROMETHEUS_VERSION PROMETHEUS_SHA256 \
      PROMETHEUS_PORT BOX_PROM_CONFIG SSH_USER BOX_USER_DATA_LOG BOX_MSAB_ENV_DIR SCRAPE_INTERVAL; do
      printf '%s=%q\n' "$v" "${!v}"
    done
    cat <<'HEADER'
install_node_exporter() { # <listen-address>
  local tgz="node_exporter-${NODE_EXPORTER_VERSION}.linux-amd64.tar.gz"
  curl -fsSL -o "/tmp/$tgz" \
    "https://github.com/prometheus/node_exporter/releases/download/v${NODE_EXPORTER_VERSION}/$tgz"
  echo "${NODE_EXPORTER_SHA256}  /tmp/$tgz" | sha256sum -c -
  tar -xzf "/tmp/$tgz" -C /opt
  install -m 0755 "/opt/node_exporter-${NODE_EXPORTER_VERSION}.linux-amd64/node_exporter" /usr/local/bin/node_exporter
  id node_exporter >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin node_exporter
  cat > /etc/systemd/system/node_exporter.service <<UNIT
[Unit]
Description=node_exporter ${NODE_EXPORTER_VERSION}
After=network-online.target

[Service]
User=node_exporter
ExecStart=/usr/local/bin/node_exporter --web.listen-address=$1
Restart=always

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now node_exporter
}
HEADER
    cat "$body"
  } >"$out"
}

# Waits for the user-data READY marker (or its FAILED marker) over SSH.
wait_box_ready() { # <public-ip> <label>
  local ip="$1" label="$2" i out
  for i in $(seq 1 120); do
    out="$(ssh_box "$ip" "if test -f $BOX_STATE_DIR/failed; then echo FAILED; elif test -f $BOX_STATE_DIR/ready; then echo READY; else echo WAIT; fi" 2>/dev/null || echo NOSSH)"
    case "$out" in
      READY) return 0 ;;
      FAILED)
        ssh_box "$ip" "sudo tail -n 40 $BOX_USER_DATA_LOG" >&2 || true
        die "$label user-data failed (log tail above)." ;;
    esac
    log "$label: $out ($i/120), waiting 10 s"
    sleep 10
  done
  die "$label not ready after 20 min."
}
