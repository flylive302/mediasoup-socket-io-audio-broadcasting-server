#!/usr/bin/env bash
# Run day: two throwaway boxes in the prod account,
# isolated from prod (own SG, default VPC, Purpose=vr03-loadtest on everything).
# The operator runs one subcommand at a time and pastes its PROOF line.
set -euo pipefail
# shellcheck source=lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

usage() {
  cat <<EOF
Usage: launch.sh <subcommand>     (profile $VR03_AWS_PROFILE, region $VR03_AWS_REGION, AZ $VR03_AZ)

In order, one at a time; paste each PROOF line before the next:
  preflight          read-only checks; prints the account id for VR03_CONFIRM_ACCOUNT
  network            security group $NAME_SG + key pair $NAME_KEY
  msab               the $MSAB_INSTANCE_TYPE MSAB box (on-demand)
  bots               the $BOTS_INSTANCE_TYPE bot box (one-time spot)
  image <git-ref>    build $IMAGE_REPO:${IMAGE_TAG_PREFIX}<sha8> on the MSAB box from git archive
  start-msab         env file + docker run; proves /health and the WebRtcServer ports
  harness            ship the harness, npm ci, patch configs, Prometheus scrape config
  status             read-only summary

Every step except preflight and status needs VR03_CONFIRM_ACCOUNT=<account id>.
Tear down with destroy.sh.
EOF
}

operator_ip() {
  local ip
  ip="$(curl -fsS --max-time 10 https://checkip.amazonaws.com | tr -d '[:space:]')" || die "could not read the operator IP."
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "operator IP '$ip' is not IPv4."
  echo "$ip"
}

instance_vcpus() { # <type>
  awsx ec2 describe-instance-types --instance-types "$1" \
    --query 'InstanceTypes[0].VCpuInfo.DefaultVCpus' --output text
}

quota_value() { # <quota code> -> integer
  local v
  v="$(awsx service-quotas get-service-quota --service-code ec2 --quota-code "$1" \
    --query 'Quota.Value' --output text)"
  printf '%.0f' "$v"
}

# vCPUs already running in the "Standard (A, C, D, H, I, M, R, T, Z)" pools; <spot|on-demand>
used_standard_vcpus() {
  awsx ec2 describe-instances --filters Name=instance-state-name,Values=pending,running \
    --query "Reservations[].Instances[].[InstanceType, InstanceLifecycle || 'on-demand', CpuOptions.CoreCount, CpuOptions.ThreadsPerCore]" \
    --output text |
    awk -v want="$1" '
      $2 == want && $1 ~ /^[acdhimrtz]/ && $1 !~ /^(inf|trn|mac|dl|hpc)/ { n += $3 * $4 }
      END { print n + 0 }'
}

cmd_preflight() {
  require_tools aws curl git node ssh ssh-keygen openssl tar
  local account arn vpc subnet ami root_dev ami_name msab_vcpu bots_vcpu offered
  account="$(caller_account)"
  arn="$(awsx sts get-caller-identity --query Arn --output text)"
  log "caller $arn"

  vpc="$(awsx ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)"
  [[ "$vpc" == vpc-* ]] || die "no default VPC in $AWS_REGION. This script never creates a VPC; stop here."
  subnet="$(awsx ec2 describe-subnets --filters "Name=vpc-id,Values=$vpc" "Name=availability-zone,Values=$VR03_AZ" \
    Name=default-for-az,Values=true --query 'Subnets[0].SubnetId' --output text)"
  [[ "$subnet" == subnet-* ]] || die "default VPC $vpc has no default subnet in $VR03_AZ. Set VR03_AZ to another AZ; never create a subnet."

  ami="$(awsx ssm get-parameter --name "$AMI_SSM_PARAM" --query Parameter.Value --output text)"
  [[ "$ami" == ami-* ]] || die "AMI lookup returned '$ami'."
  read -r root_dev ami_name < <(awsx ec2 describe-images --image-ids "$ami" \
    --query 'Images[0].[RootDeviceName, Name]' --output text)
  [[ "$root_dev" == /dev/* ]] || die "AMI $ami has no root device name."

  offered="$(awsx ec2 describe-instance-type-offerings --location-type availability-zone \
    --filters "Name=location,Values=$VR03_AZ" "Name=instance-type,Values=$MSAB_INSTANCE_TYPE,$BOTS_INSTANCE_TYPE" \
    --query 'InstanceTypeOfferings[].InstanceType' --output text | tr '\t' ' ')"
  [[ " $offered " == *" $MSAB_INSTANCE_TYPE "* ]] || die "$MSAB_INSTANCE_TYPE not offered in $VR03_AZ."
  [[ " $offered " == *" $BOTS_INSTANCE_TYPE "* ]] || die "$BOTS_INSTANCE_TYPE not offered in $VR03_AZ."

  msab_vcpu="$(instance_vcpus "$MSAB_INSTANCE_TYPE")"
  bots_vcpu="$(instance_vcpus "$BOTS_INSTANCE_TYPE")"
  local od_quota od_used spot_quota spot_used od_free spot_free
  od_quota="$(quota_value "$QUOTA_ON_DEMAND")"
  spot_quota="$(quota_value "$QUOTA_SPOT")"
  od_used="$(used_standard_vcpus on-demand)"
  spot_used="$(used_standard_vcpus spot)"
  od_free=$((od_quota - od_used))
  spot_free=$((spot_quota - spot_used))
  log "on-demand vCPU quota $QUOTA_ON_DEMAND=$od_quota used=$od_used free=$od_free need=$msab_vcpu"
  log "spot vCPU quota $QUOTA_SPOT=$spot_quota used=$spot_used free=$spot_free need=$bots_vcpu"
  ((od_free >= msab_vcpu)) || die "on-demand vCPU headroom $od_free < $msab_vcpu."
  ((spot_free >= bots_vcpu)) || die "spot vCPU headroom $spot_free < $bots_vcpu."

  local op_ip counts total
  op_ip="$(operator_ip)"
  counts="$(tagged_counts)"
  awk '{ print "   tagged " $0 }' <<<"$counts" >&2
  total="$(awk '{ s += $2 } END { print s + 0 }' <<<"$counts")"
  ((total == 0)) || die "$total resources already carry Purpose=$PURPOSE_TAG. Run destroy.sh (or finish the earlier run) first."

  ensure_state_dir
  rm -f "$STATE_FILE"
  state_set ACCOUNT_ID "$account"
  state_set VPC_ID "$vpc"
  state_set SUBNET_ID "$subnet"
  state_set AZ "$VR03_AZ"
  state_set AMI_ID "$ami"
  state_set ROOT_DEVICE "$root_dev"

  proof "preflight: account=$account region=$AWS_REGION vpc=$vpc subnet=$subnet az=$VR03_AZ ami=$ami ($ami_name)" \
    "on_demand_vcpu_free=$od_free>=$msab_vcpu spot_vcpu_free=$spot_free>=$bots_vcpu operator_ip=$op_ip tagged_resources=0"
  echo "Next: export VR03_CONFIRM_ACCOUNT=$account"
}

# Adds one ingress rule; an existing identical rule is fine.
authorize_ingress() { # <sg> <ip-permissions> <rule-name>
  local err
  if ! err="$(awsx ec2 authorize-security-group-ingress --group-id "$1" --ip-permissions "$2" \
    --tag-specifications "$(tag_spec security-group-rule "$3")" 2>&1 >/dev/null)"; then
    [[ "$err" == *InvalidPermission.Duplicate* ]] || die "authorize ingress on $1 failed: $err"
    log "rule $3 already present"
  fi
}

cmd_network() {
  require_confirmed_account
  require_tools ssh-keygen
  local vpc sg op_ip key_id
  vpc="$(state_need VPC_ID)"

  sg="$(tagged_security_groups)"
  [[ "$sg" != *" "* ]] || die "more than one tagged SG: $sg"
  if [[ -z "$sg" ]]; then
    sg="$(awsx ec2 create-security-group --group-name "$NAME_SG" --vpc-id "$vpc" \
      --description "vr03 load test boxes - disposable, Purpose=$PURPOSE_TAG" \
      --tag-specifications "$(tag_spec security-group "$NAME_SG")" --query GroupId --output text)"
    log "created $sg"
  fi
  assert_tagged "$sg"
  op_ip="$(operator_ip)"
  authorize_ingress "$sg" "IpProtocol=-1,UserIdGroupPairs=[{GroupId=$sg,Description=box-to-box}]" "${NAME_SG}-self"
  authorize_ingress "$sg" "IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=$op_ip/32,Description=operator-ssh}]" "${NAME_SG}-ssh"
  state_set SG_ID "$sg"
  state_set OPERATOR_IP "$op_ip"

  key_id="$(tagged_key_pairs)"
  if [[ -z "$key_id" ]]; then
    ensure_state_dir
    rm -f "$PEM" "$PEM.pub"
    (umask 077 && ssh-keygen -q -t ed25519 -N '' -C "$NAME_KEY" -f "$PEM")
    chmod 600 "$PEM"
    key_id="$(awsx ec2 import-key-pair --key-name "$NAME_KEY" --public-key-material "fileb://$PEM.pub" \
      --tag-specifications "$(tag_spec key-pair "$NAME_KEY")" --query KeyPairId --output text)"
    log "imported $key_id (private key never left this machine)"
  else
    [[ -f "$PEM" ]] || die "key pair $key_id exists but $PEM is gone. Run destroy.sh and start over."
  fi
  assert_tagged "$key_id"
  state_set KEY_PAIR_ID "$key_id"

  local rules
  # shellcheck disable=SC2016  # JMESPath backticks, not shell
  rules="$(awsx ec2 describe-security-group-rules --filters "Name=group-id,Values=$sg" \
    --query 'SecurityGroupRules[?IsEgress==`false`].[IpProtocol, FromPort, ToPort, CidrIpv4 || ReferencedGroupInfo.GroupId]' \
    --output text | tr '\t' ' ' | paste -sd ';' -)"
  proof "network: sg=$sg ingress=[$rules] key=$NAME_KEY/$key_id Purpose=$PURPOSE_TAG"
}

# launch_box <Name> <type> <root GB> <user-data body> <spot|on-demand> -> instance id
launch_box() {
  local name="$1" type="$2" gb="$3" body="$4" market="$5" id
  id="$(tagged_instance_by_name "$name")"
  if [[ -n "$id" ]]; then
    log "$name already exists: $id"
    echo "$id"
    return
  fi
  local ami root_dev subnet sg rendered
  ami="$(state_need AMI_ID)"
  root_dev="$(state_need ROOT_DEVICE)"
  subnet="$(state_need SUBNET_ID)"
  sg="$(state_need SG_ID)"
  assert_tagged "$sg"
  rendered="$STATE_DIR/user-data-$name.rendered.sh"
  render_user_data "$body" "$rendered"

  local -a tags=(
    "$(tag_spec instance "$name")"
    "$(tag_spec volume "$name")"
    "$(tag_spec network-interface "$name")"
  )
  local -a market_args=()
  if [[ "$market" == spot ]]; then
    tags+=("$(tag_spec spot-instances-request "$name")")
    market_args=(--instance-market-options
      'MarketType=spot,SpotOptions={SpotInstanceType=one-time,InstanceInterruptionBehavior=terminate}')
  fi
  id="$(awsx ec2 run-instances --count 1 --image-id "$ami" --instance-type "$type" --key-name "$NAME_KEY" \
    --network-interfaces "DeviceIndex=0,SubnetId=$subnet,Groups=$sg,AssociatePublicIpAddress=true,DeleteOnTermination=true" \
    --block-device-mappings "[{\"DeviceName\":\"$root_dev\",\"Ebs\":{\"VolumeSize\":$gb,\"VolumeType\":\"gp3\",\"DeleteOnTermination\":true}}]" \
    --metadata-options HttpTokens=required,HttpEndpoint=enabled \
    --instance-initiated-shutdown-behavior terminate \
    --user-data "file://$rendered" \
    "${market_args[@]}" \
    --tag-specifications "${tags[@]}" \
    --query 'Instances[0].InstanceId' --output text)"
  [[ "$id" == i-* ]] || die "run-instances returned '$id'."
  log "launched $name: $id"
  echo "$id"
}

# record_box <PREFIX> <instance id>: waits running, stores ids + IPs in state.env
record_box() {
  local prefix="$1" id="$2" priv pub spot
  assert_tagged "$id"
  awsx ec2 wait instance-running --instance-ids "$id"
  read -r priv pub spot < <(awsx ec2 describe-instances --instance-ids "$id" \
    --query 'Reservations[0].Instances[0].[PrivateIpAddress, PublicIpAddress, SpotInstanceRequestId]' --output text)
  [[ "$pub" =~ ^[0-9.]+$ ]] || die "$id has no public IP ($pub)."
  state_set "${prefix}_INSTANCE_ID" "$id"
  state_set "${prefix}_PRIVATE_IP" "$priv"
  state_set "${prefix}_PUBLIC_IP" "$pub"
  [[ "$spot" == sir-* ]] && state_set "${prefix}_SPOT_REQUEST_ID" "$spot"
  return 0
}

cmd_msab() {
  require_confirmed_account
  local id pub facts docker_v redis_ping nodeexp
  id="$(launch_box "$NAME_MSAB" "$MSAB_INSTANCE_TYPE" "$MSAB_ROOT_GB" "$RUN_DAY_DIR/user-data-msab.sh" on-demand)"
  record_box MSAB "$id"
  pub="$(state_need MSAB_PUBLIC_IP)"
  wait_box_ready "$pub" "$NAME_MSAB"
  facts="$(ssh_box "$pub" "sudo docker version --format '{{.Server.Version}}'; sudo docker exec $REDIS_CONTAINER redis-cli -p $REDIS_PORT ping; curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:$NODE_EXPORTER_PORT/metrics" | paste -sd ' ' -)"
  read -r docker_v redis_ping nodeexp <<<"$facts"
  [[ "$redis_ping" == PONG && "$nodeexp" == 200 ]] || die "MSAB box not healthy: $facts"
  proof "msab: $id $MSAB_INSTANCE_TYPE running private=$(state_get MSAB_PRIVATE_IP) public=$pub docker=$docker_v redis=$redis_ping node_exporter=$nodeexp"
}

cmd_bots() {
  require_confirmed_account
  local id pub facts node_v cpus prom nodeexp
  id="$(launch_box "$NAME_BOTS" "$BOTS_INSTANCE_TYPE" "$BOTS_ROOT_GB" "$RUN_DAY_DIR/user-data-bots.sh" spot)"
  record_box BOTS "$id"
  pub="$(state_need BOTS_PUBLIC_IP)"
  wait_box_ready "$pub" "$NAME_BOTS"
  facts="$(ssh_box "$pub" "node --version; nproc; curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:$PROMETHEUS_PORT/-/ready; curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:$NODE_EXPORTER_PORT/metrics" | paste -sd ' ' -)"
  read -r node_v cpus prom nodeexp <<<"$facts"
  [[ "$prom" == 200 && "$nodeexp" == 200 ]] || die "bot box not healthy: $facts"
  proof "bots: $id $BOTS_INSTANCE_TYPE spot=$(state_get BOTS_SPOT_REQUEST_ID) running private=$(state_get BOTS_PRIVATE_IP) public=$pub vcpus=$cpus node=$node_v prometheus=$prom node_exporter=$nodeexp"
}

cmd_image() {
  local ref="${1:-}"
  [[ -n "$ref" ]] || die "usage: launch.sh image <git-ref>   (the landed work commit)"
  require_confirmed_account
  local sha sha8 tag pub
  sha="$(git -C "$REPO_ROOT" rev-parse --verify "${ref}^{commit}")" || die "unknown git ref '$ref'."
  sha8="$(git -C "$REPO_ROOT" rev-parse --short=8 "$sha")"
  tag="${IMAGE_TAG_PREFIX}${sha8}"
  [[ "$tag" != sha-* ]] || die "image tag '$tag' starts with sha- (reserved for ECR releases)."
  [[ "$tag" =~ ^${IMAGE_TAG_PREFIX}[0-9a-f]{8,}$ ]] || die "image tag '$tag' is malformed."
  git -C "$REPO_ROOT" cat-file -e "${sha}:${SPIKE_MARKER_FILE}" 2>/dev/null ||
    die "$ref ($sha8) has no $SPIKE_MARKER_FILE — not the camera-video spike code."
  pub="$(state_need MSAB_PUBLIC_IP)"

  log "shipping git archive of $sha to the MSAB box"
  git -C "$REPO_ROOT" archive --format=tar "$sha" |
    ssh_box "$pub" 'set -e; rm -rf ~/msab-src; mkdir -p ~/msab-src; tar -x -C ~/msab-src'
  log "docker build $IMAGE_REPO:$tag on the box (several minutes)"
  ssh_box "$pub" "cd ~/msab-src && sudo docker build -f docker/Dockerfile --label $IMAGE_COMMIT_LABEL=$sha -t $IMAGE_REPO:$tag ."
  local inspect
  inspect="$(ssh_box "$pub" "sudo docker image inspect $IMAGE_REPO:$tag --format '{{.Id}} {{index .Config.Labels \"$IMAGE_COMMIT_LABEL\"}}'")"
  [[ "$inspect" == *" $sha" ]] || die "built image does not carry commit $sha: $inspect"
  state_set IMAGE_TAG "$tag"
  state_set IMAGE_COMMIT "$sha"
  proof "image: $IMAGE_REPO:$tag commit=$sha id=${inspect%% *} built on $NAME_MSAB, local only (never pushed)"
}

ensure_secret() { # <file>
  [[ -s "$1" ]] && return 0
  ensure_state_dir
  (umask 077 && openssl rand -hex 32 | tr -d '\n' >"$1")
  chmod 600 "$1"
}
read_secret() { # <file>
  local v
  v="$(<"$1")"
  ((${#v} >= 48)) || die "$1 is shorter than 48 chars."
  printf '%s' "$v"
}

# The c7i-xlarge configs the run day patches; every one shares target + prometheus.
harness_configs() {
  local f found=0
  for f in "$HARNESS_DIR"/config.*-c7i-xlarge.json; do
    [[ -f "$f" ]] || continue
    found=1
    basename "$f"
  done
  ((found)) || die "no config.*-c7i-xlarge.json in $HARNESS_DIR."
}

# Union of every video ramp config's --dry-run LIVESTREAM_SPIKE_ROOM_IDS line.
spike_room_ids() {
  [[ -d "$HARNESS_DIR/node_modules/@roamhq/wrtc" ]] || die "run 'npm ci' in $HARNESS_DIR first (the dry run loads wrtc)."
  local allow f line n=0 all=""
  allow="$(tr '[:upper:]' '[:lower:]' <<<"$HARNESS_PLACEHOLDER_HOST")"
  for f in "$HARNESS_DIR"/config.video-ramp-*-c7i-xlarge.json; do
    [[ -f "$f" ]] || continue
    line="$(cd "$HARNESS_DIR" && env -u LOAD_INTERNAL_KEY LOAD_HARNESS_ALLOW_TARGET="$allow" \
      LOAD_JWT_SECRET=dry-run-placeholder-not-a-real-secret-0000 \
      node run-video.mjs --config "$f" --dry-run | grep '^LIVESTREAM_SPIKE_ROOM_IDS=')" ||
      die "dry run of $(basename "$f") printed no LIVESTREAM_SPIKE_ROOM_IDS line."
    [[ "$(wc -l <<<"$line")" -eq 1 ]] || die "dry run of $(basename "$f") printed more than one ids line."
    all+="${line#LIVESTREAM_SPIKE_ROOM_IDS=},"
    n=$((n + 1))
  done
  ((n > 0)) || die "no config.video-ramp-*-c7i-xlarge.json found."
  local ids
  ids="$(tr ',' '\n' <<<"$all" | { grep -v '^$' || true; } | sort -u | paste -sd ',' -)"
  [[ "$ids" =~ ^[A-Za-z0-9_-]+(,[A-Za-z0-9_-]+)*$ ]] || die "unexpected spike room ids: '$ids'"
  echo "$ids"
}

# target.origin shared by every patched config -> CORS_ORIGINS.
harness_origin() {
  local -a files
  mapfile -t files < <(harness_configs)
  # shellcheck disable=SC2016  # JavaScript template literals, not shell
  (cd "$HARNESS_DIR" && node -e '
    const origins = new Set(process.argv.slice(1).map((f) => JSON.parse(require("fs").readFileSync(f, "utf8")).target.origin));
    if (origins.size !== 1) { console.error(`configs disagree on target.origin: ${[...origins]}`); process.exit(1); }
    const [o] = origins;
    if (!/^https:\/\/[a-z0-9.-]+$/.test(o)) { console.error(`odd origin ${o}`); process.exit(1); }
    console.log(o);' "${files[@]}")
}

# docker --env-file is not a shell: no quotes, one KEY=value per line.
msab_env_file() { # <spike ids> <origin>
  local iid ip jwt key
  iid="$(state_need MSAB_INSTANCE_ID)"
  ip="$(state_need MSAB_PRIVATE_IP)"
  jwt="$(read_secret "$JWT_SECRET_FILE")"
  key="$(read_secret "$INTERNAL_KEY_FILE")"
  cat <<EOF
NODE_ENV=production
PORT=$MSAB_PORT
LOG_LEVEL=info
INSTANCE_ID_OVERRIDE=$iid
AWS_REGION=$VR03_AWS_REGION
REDIS_HOST=127.0.0.1
REDIS_PORT=$REDIS_PORT
LARAVEL_API_URL=$LARAVEL_STUB_URL
MEDIASOUP_NUM_WORKERS=$MEDIASOUP_NUM_WORKERS
MEDIASOUP_LISTEN_IP=0.0.0.0
MEDIASOUP_ANNOUNCED_IP=$ip
MEDIASOUP_RTC_MIN_PORT=$MEDIASOUP_RTC_MIN_PORT
MEDIASOUP_RTC_MAX_PORT=$MEDIASOUP_RTC_MAX_PORT
CORS_ORIGINS=$2
CASCADE_ENABLED=false
AFFINITY_ENABLED=true
BROADCAST_HLS_ENABLED=false
LIVESTREAM_VIDEO_ENABLED=true
LIVESTREAM_SPIKE_ROOM_IDS=$1
CLOUDWATCH_ENABLED=false
CLOUDFLARE_TURN_KEY_ID=vr03-loadtest-no-turn
CLOUDFLARE_TURN_API_KEY=vr03-loadtest-no-turn
JWT_SECRET=$jwt
LARAVEL_INTERNAL_KEY=$key
EOF
}

cmd_start_msab() {
  require_confirmed_account
  local pub tag ids origin
  pub="$(state_need MSAB_PUBLIC_IP)"
  tag="$(state_need IMAGE_TAG)"
  ids="$(spike_room_ids)"
  origin="$(harness_origin)"
  ensure_secret "$JWT_SECRET_FILE"
  ensure_secret "$INTERNAL_KEY_FILE"

  ssh_box "$pub" "sudo docker image inspect $IMAGE_REPO:$tag >/dev/null" || die "image $IMAGE_REPO:$tag is not on the box — run 'launch.sh image <ref>'."
  # Built in memory first so a failed read never ships a half-written env file.
  local env_content
  env_content="$(msab_env_file "$ids" "$origin")"
  printf '%s\n' "$env_content" |
    ssh_box "$pub" "sudo sh -c 'umask 077; mkdir -p $(dirname "$BOX_MSAB_ENV"); cat > $BOX_MSAB_ENV; chmod 600 $BOX_MSAB_ENV'"

  # NODE_ENV=production refuses to boot without TURN keys; the dummy keys would make every
  # transport wait on a Cloudflare 401, so the TURN API host resolves to a closed local port.
  ssh_box "$pub" "sudo docker rm -f $MSAB_CONTAINER >/dev/null 2>&1 || true; sudo docker run -d --name $MSAB_CONTAINER \
    --restart unless-stopped --network host --env-file $BOX_MSAB_ENV \
    --add-host $TURN_API_HOST:127.0.0.1 --ulimit nofile=1048576:1048576 \
    --log-opt max-size=100m --log-opt max-file=5 $IMAGE_REPO:$tag >/dev/null"

  local health="" i
  for i in $(seq 1 60); do
    health="$(ssh_box "$pub" "curl -fsS --max-time 3 http://127.0.0.1:$MSAB_PORT/health" 2>/dev/null || true)"
    [[ -n "$health" ]] && break
    log "waiting for /health ($i/60)"
    sleep 3
  done
  if [[ -z "$health" ]]; then
    ssh_box "$pub" "sudo docker logs --tail 40 $MSAB_CONTAINER" >&2 || true
    die "MSAB /health did not answer (container log tail above)."
  fi

  local last_port=$((MEDIASOUP_RTC_MIN_PORT + MEDIASOUP_NUM_WORKERS - 1)) p missing=""
  for p in $(seq "$MEDIASOUP_RTC_MIN_PORT" "$last_port"); do
    ssh_box "$pub" "sudo ss -Hlun 'sport = :$p' | grep -q . && sudo ss -Hltn 'sport = :$p' | grep -q ." || missing+=" $p"
  done
  [[ -z "$missing" ]] || die "WebRtcServer ports not listening (udp+tcp):$missing"

  local turn
  turn="$(ssh_box "$pub" "sudo docker exec $MSAB_CONTAINER getent ahostsv4 $TURN_API_HOST" | awk 'NR==1{print $1}' || true)"
  [[ "$turn" == 127.0.0.1 ]] || log "WARN: TURN API host not pinned ($turn) — each transport will wait on a Cloudflare 401."

  proof "start-msab: image=$IMAGE_REPO:$tag health=$(tr -d '\n' <<<"$health" | cut -c1-120) webrtc_ports=$MEDIASOUP_RTC_MIN_PORT-$last_port udp+tcp listening" \
    "spike_rooms=$(tr ',' '\n' <<<"$ids" | wc -l | tr -d ' ') announced_ip=$(state_get MSAB_PRIVATE_IP) cors=$origin turn_host=$turn"
}

prometheus_config() { # <msab private ip>
  cat <<EOF
global:
  scrape_interval: $SCRAPE_INTERVAL
scrape_configs:
  - job_name: msab
    honor_labels: true
    metrics_path: /metrics/prometheus
    http_headers:
      X-Internal-Key:
        files: [$BOX_PROM_KEY]
    static_configs:
      - targets: ['$1:$MSAB_PORT']
        labels: {region: $VR03_AWS_REGION}
  - job_name: node-msab
    honor_labels: true
    static_configs:
      - targets: ['$1:$NODE_EXPORTER_PORT']
        labels: {region: $VR03_AWS_REGION, box: $NAME_MSAB}
  - job_name: node-bots
    honor_labels: true
    static_configs:
      - targets: ['127.0.0.1:$NODE_EXPORTER_PORT']
        labels: {region: $BOTS_NODE_REGION_LABEL, box: $NAME_BOTS}
EOF
}

# Runs on the bot box: swap the placeholder target for the MSAB private IP, once per file.
# shellcheck disable=SC2016  # JavaScript template literals, not shell
readonly PATCH_CONFIGS_JS='
const fs = require("fs");
const [from, to, region, workers, promUrl, ...files] = process.argv.slice(1);
if (!files.length) throw new Error("no configs to patch");
for (const f of files) {
  const text = fs.readFileSync(f, "utf8");
  const needle = JSON.stringify(from);
  const hits = text.split(needle).length - 1;
  if (hits !== 1) throw new Error(`${f}: placeholder ${from} found ${hits} times, want exactly 1`);
  const patched = text.replace(needle, JSON.stringify(to));
  const c = JSON.parse(patched);
  if (c.target.url !== to) throw new Error(`${f}: target.url is not ${to} after patch`);
  if (c.target.region !== region) throw new Error(`${f}: target.region ${c.target.region} != ${region}`);
  if (String(c.target.expectedWorkers) !== workers) throw new Error(`${f}: expectedWorkers ${c.target.expectedWorkers} != ${workers}`);
  if (c.prometheus?.url !== promUrl) throw new Error(`${f}: prometheus.url ${c.prometheus?.url} != ${promUrl}`);
  fs.writeFileSync(f, patched);
  console.log(`patched ${f}`);
}
'

# Runs on the bot box: prints "<up>/<total>" of Prometheus active targets.
# shellcheck disable=SC2016  # JavaScript template literals, not shell
readonly TARGETS_UP_JS='
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const t = JSON.parse(s).data.activeTargets;
  console.log(`${t.filter((x) => x.health === "up").length}/${t.length}`);
});
'

cmd_harness() {
  require_confirmed_account
  local pub msab_ip tarball
  pub="$(state_need BOTS_PUBLIC_IP)"
  msab_ip="$(state_need MSAB_PRIVATE_IP)"
  [[ -s "$JWT_SECRET_FILE" && -s "$INTERNAL_KEY_FILE" ]] || die "secrets missing — run 'launch.sh start-msab' first."

  ensure_state_dir
  tarball="$STATE_DIR/harness.tar"
  # Local-only files never leave this machine: env files, the gitignored config.json, runs, deps.
  tar -C "$HARNESS_DIR" --exclude=./node_modules --exclude=./runs --exclude='./.env*' --exclude=./config.json -cf "$tarball" .
  if tar -tf "$tarball" | grep -E '(^|/)(node_modules|runs)/|(^|/)\.env|^\./config\.json$|\.pem$|\.secret$|internal\.key$|state\.env$'; then
    rm -f "$tarball"
    die "harness tarball would carry the entries above. Not shipping."
  fi
  log "shipping harness ($(du -h "$tarball" | cut -f1)) to the bot box"
  ssh_box "$pub" "mkdir -p ~/$BOX_HARNESS_DIR && tar -x -C ~/$BOX_HARNESS_DIR" <"$tarball"
  rm -f "$tarball"
  ssh_box "$pub" "cd ~/$BOX_HARNESS_DIR && npm ci --no-audit --no-fund"

  local -a configs
  mapfile -t configs < <(harness_configs)
  local placeholder="http://$HARNESS_PLACEHOLDER_HOST:$MSAB_PORT" target="http://$msab_ip:$MSAB_PORT"
  local patched
  patched="$(ssh_box "$pub" "cd ~/$BOX_HARNESS_DIR && node -e '$PATCH_CONFIGS_JS' '$placeholder' '$target' '$VR03_AWS_REGION' '$MEDIASOUP_NUM_WORKERS' 'http://127.0.0.1:$PROMETHEUS_PORT' ${configs[*]}")"
  echo "$patched" >&2
  [[ "$(grep -c '^patched ' <<<"$patched")" -eq "${#configs[@]}" ]] || die "not every config was patched."

  local jwt key
  jwt="$(read_secret "$JWT_SECRET_FILE")"
  key="$(read_secret "$INTERNAL_KEY_FILE")"
  printf 'export LOAD_HARNESS_ALLOW_TARGET=%s\nexport LOAD_JWT_SECRET=%s\nexport LOAD_INTERNAL_KEY=%s\n' \
    "$msab_ip" "$jwt" "$key" | ssh_box "$pub" "umask 077; cat > ~/$BOX_HARNESS_ENV; chmod 600 ~/$BOX_HARNESS_ENV"

  printf '%s' "$key" |
    ssh_box "$pub" "sudo sh -c 'umask 077; cat > $BOX_PROM_KEY; chown prometheus:prometheus $BOX_PROM_KEY; chmod 600 $BOX_PROM_KEY'"
  prometheus_config "$msab_ip" |
    ssh_box "$pub" "sudo sh -c 'cat > $BOX_PROM_CONFIG.new && promtool check config $BOX_PROM_CONFIG.new >&2 && mv $BOX_PROM_CONFIG.new $BOX_PROM_CONFIG && chown prometheus:prometheus $BOX_PROM_CONFIG && systemctl restart prometheus'"

  local up="" want i regions
  want="$(prometheus_config "$msab_ip" | grep -c 'targets:')"
  for i in $(seq 1 24); do
    up="$(ssh_box "$pub" "curl -fsS http://127.0.0.1:$PROMETHEUS_PORT/api/v1/targets | node -e '$TARGETS_UP_JS'" 2>/dev/null || true)"
    [[ "$up" == "$want/$want" ]] && break
    log "Prometheus targets up: ${up:-?} ($i/24)"
    sleep 5
  done
  [[ "$up" == "$want/$want" ]] || die "Prometheus targets up $up, want $want/$want (check X-Internal-Key and the SG self rule)."
  regions="$(ssh_box "$pub" "curl -fsS http://127.0.0.1:$PROMETHEUS_PORT/api/v1/label/region/values")"
  [[ "$regions" == *"\"$VR03_AWS_REGION\""* ]] || die "region label values lack $VR03_AWS_REGION: $regions"

  # shellcheck disable=SC2001  # a capture group, not a plain replace
  proof "harness: configs_patched=${#configs[@]} target=$target allow_target=$msab_ip targets_up=$up region_values=$(sed 's/.*"data":\(\[[^]]*\]\).*/\1/' <<<"$regions")"
}

cmd_status() {
  log "account $(caller_account), region $AWS_REGION"
  echo "Tagged Purpose=$PURPOSE_TAG resources:"
  # shellcheck disable=SC2016  # JMESPath backticks, not shell
  awsx ec2 describe-instances --filters "$TAG_FILTER" \
    --query 'Reservations[].Instances[].[Tags[?Key==`Name`]|[0].Value, InstanceId, InstanceType, State.Name, PrivateIpAddress, PublicIpAddress]' \
    --output table
  tagged_counts | sed 's/^/  /'
  if [[ -f "$STATE_FILE" ]]; then
    echo "state.env:"
    sed 's/^/  /' "$STATE_FILE"
  fi
  local msab_pub bots_pub
  msab_pub="$(state_get MSAB_PUBLIC_IP)"
  bots_pub="$(state_get BOTS_PUBLIC_IP)"
  if [[ -n "$msab_pub" && -f "$PEM" ]]; then
    echo "MSAB /health: $(ssh_box "$msab_pub" "curl -fsS --max-time 3 http://127.0.0.1:$MSAB_PORT/health" 2>/dev/null || echo unreachable)"
    echo "MSAB:  $(ssh_hint "$msab_pub")"
  fi
  if [[ -n "$bots_pub" && -f "$PEM" ]]; then
    echo "Bots:  $(ssh_hint "$bots_pub")"
    echo "Copy results back: scp -i $PEM -o IdentitiesOnly=yes -o UserKnownHostsFile=$KNOWN_HOSTS -r $SSH_USER@$bots_pub:$BOX_HARNESS_DIR/runs $HARNESS_DIR/runs/from-bots-$(date +%Y%m%d)"
  fi
  proof "status: $(tagged_counts | tr '\n' ' ')"
}

main() {
  local sub="${1:-}"
  [[ -n "$sub" ]] || { usage; exit 1; }
  shift
  case "$sub" in
    preflight) cmd_preflight ;;
    network) cmd_network ;;
    msab) cmd_msab ;;
    bots) cmd_bots ;;
    image) cmd_image "$@" ;;
    start-msab) cmd_start_msab ;;
    harness) cmd_harness ;;
    status) cmd_status ;;
    -h | --help | help) usage ;;
    *) usage; die "unknown subcommand '$sub'" ;;
  esac
}

main "$@"
