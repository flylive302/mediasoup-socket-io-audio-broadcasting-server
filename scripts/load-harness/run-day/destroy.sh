#!/usr/bin/env bash
# Tears down everything launch.sh made, in the prod account. Ids come ONLY from the
# Purpose=vr03-loadtest tag filter, and each id's tag is re-read before it is
# deleted; state.env is a cross-check, never a source. Safe to re-run.
set -euo pipefail
# shellcheck source=lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

usage() {
  cat <<EOF
Usage: VR03_CONFIRM_ACCOUNT=<account id> destroy.sh

Deletes every resource tagged Purpose=$PURPOSE_TAG in $VR03_AWS_REGION (profile $VR03_AWS_PROFILE):
cancel spot requests -> terminate instances -> wait terminated -> delete leftover volumes
and network interfaces -> delete the security group -> delete the key pair and the local pem.
Ends with a count per type; exits non-zero unless every count is 0. Only then are the local
secrets and state.env removed.
EOF
}

# Warns when state.env names an id the tag filter did not return (never acts on it).
cross_check() { # <state key> <space-separated tagged ids>
  local want
  want="$(state_get "$1")"
  [[ -z "$want" ]] && return 0
  [[ " $2 " == *" $want "* ]] && return 0
  log "note: state.env $1=$want is not among the tagged ids found now ('$2') — already gone or never tagged; not touched."
}

destroy_instances() {
  local ids id
  ids="$(tagged_instances)"
  cross_check MSAB_INSTANCE_ID "$ids"
  cross_check BOTS_INSTANCE_ID "$ids"
  [[ -z "$ids" ]] && { log "no tagged instances"; return 0; }
  local name
  for id in $ids; do
    assert_tagged "$id"
    name="$(awsx ec2 describe-tags --filters "Name=resource-id,Values=$id" Name=key,Values=Name \
      --query 'Tags[0].Value' --output text)"
    [[ "$name" == "$NAME_MSAB" || "$name" == "$NAME_BOTS" ]] || die "$id is tagged Purpose=$PURPOSE_TAG but named '$name'. Refusing; check it by hand."
  done
  log "terminating: $ids"
  # shellcheck disable=SC2086
  awsx ec2 terminate-instances --instance-ids $ids --query 'TerminatingInstances[].[InstanceId, CurrentState.Name]' --output text >&2
  # shellcheck disable=SC2086
  awsx ec2 wait instance-terminated --instance-ids $ids
  log "terminated: $ids"
}

cancel_spot_requests() {
  local ids id
  ids="$(tagged_spot_requests)"
  cross_check BOTS_SPOT_REQUEST_ID "$ids"
  [[ -z "$ids" ]] && { log "no open/active tagged spot requests"; return 0; }
  for id in $ids; do assert_tagged "$id"; done
  log "cancelling spot requests: $ids"
  # shellcheck disable=SC2086
  awsx ec2 cancel-spot-instance-requests --spot-instance-request-ids $ids --output text >&2
}

# DeleteOnTermination removes root volumes and ENIs with the instance; this catches leftovers.
delete_leftover_volumes() {
  local ids id i
  for i in $(seq 1 24); do
    ids="$(_tagged_ids ec2 describe-volumes --filters "$TAG_FILTER" Name=status,Values=in-use,deleting \
      --query 'Volumes[].VolumeId')"
    [[ -z "$ids" ]] && break
    log "volumes still attached/deleting: $ids ($i/24)"
    sleep 5
  done
  ids="$(_tagged_ids ec2 describe-volumes --filters "$TAG_FILTER" Name=status,Values=available,error \
    --query 'Volumes[].VolumeId')"
  for id in $ids; do
    assert_tagged "$id"
    log "deleting volume $id"
    awsx ec2 delete-volume --volume-id "$id"
  done
}

delete_leftover_enis() {
  local ids id i
  for i in $(seq 1 24); do
    ids="$(_tagged_ids ec2 describe-network-interfaces --filters "$TAG_FILTER" Name=status,Values=in-use,attaching,detaching \
      --query 'NetworkInterfaces[].NetworkInterfaceId')"
    [[ -z "$ids" ]] && break
    log "network interfaces still in use: $ids ($i/24)"
    sleep 5
  done
  ids="$(_tagged_ids ec2 describe-network-interfaces --filters "$TAG_FILTER" Name=status,Values=available \
    --query 'NetworkInterfaces[].NetworkInterfaceId')"
  for id in $ids; do
    assert_tagged "$id"
    log "deleting network interface $id"
    awsx ec2 delete-network-interface --network-interface-id "$id"
  done
}

delete_security_groups() {
  local ids id i err
  ids="$(tagged_security_groups)"
  cross_check SG_ID "$ids"
  for id in $ids; do
    assert_tagged "$id"
    for i in $(seq 1 24); do
      if err="$(awsx ec2 delete-security-group --group-id "$id" 2>&1)"; then
        log "deleted security group $id"
        break
      fi
      [[ "$err" == *DependencyViolation* ]] || die "delete-security-group $id: $err"
      log "security group $id still referenced ($i/24), waiting 5 s"
      sleep 5
    done
  done
}

delete_key_pairs() {
  local ids id
  ids="$(tagged_key_pairs)"
  cross_check KEY_PAIR_ID "$ids"
  for id in $ids; do
    assert_tagged "$id"
    log "deleting key pair $id"
    awsx ec2 delete-key-pair --key-pair-id "$id"
  done
  rm -f "$PEM" "$PEM.pub" "$KNOWN_HOSTS"
}

main() {
  case "${1:-}" in
    "") ;;
    -h | --help | help) usage; exit 0 ;;
    *) usage; die "destroy.sh takes no arguments — it acts only on the Purpose=$PURPOSE_TAG tag." ;;
  esac
  require_confirmed_account
  log "account $(caller_account), region $AWS_REGION, tag Purpose=$PURPOSE_TAG"

  # A spot request left open could relaunch a box while the instances terminate.
  cancel_spot_requests
  destroy_instances
  delete_leftover_volumes
  delete_leftover_enis
  delete_security_groups
  delete_key_pairs

  local counts total
  counts="$(tagged_counts)"
  echo
  printf '%-28s %s\n' "tagged resource (Purpose=$PURPOSE_TAG)" remaining
  awk '{ printf "%-28s %s\n", $1, $2 }' <<<"$counts"
  total="$(awk '{ s += $2 } END { print s + 0 }' <<<"$counts")"
  if ((total != 0)); then
    proof "destroy: NOT CLEAN, $total tagged resources remain in $AWS_REGION — re-run destroy.sh"
    exit 1
  fi
  rm -f "$JWT_SECRET_FILE" "$INTERNAL_KEY_FILE" "$STATE_FILE"
  proof "destroy: all counts 0 in $AWS_REGION ($(tr '\n' ' ' <<<"$counts" | sed 's/ $//'))"
}

main "$@"
