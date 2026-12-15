# shellcheck shell=bash
# cloud-init body for the vr03 MSAB box. launch.sh prepends the constants header
# (render_user_data in lib.sh) — run alone, the ${VAR:?} checks stop it.
# Installs docker (pinned), Redis on 127.0.0.1, node_exporter, prod's kernel tuning.
# The MSAB container itself is started later by `launch.sh start-msab`.
set -euo pipefail
exec > >(tee -a "${BOX_USER_DATA_LOG:?}") 2>&1
mkdir -p "${BOX_STATE_DIR:?}"
trap '[ "$?" -eq 0 ] || touch "$BOX_STATE_DIR/failed"' EXIT

: "${DOCKER_CE_VERSION:?}" "${REDIS_IMAGE:?}" "${REDIS_CONTAINER:?}" "${REDIS_PORT:?}"
: "${MEDIASOUP_RTC_MIN_PORT:?}" "${MEDIASOUP_RTC_MAX_PORT:?}" "${NODE_EXPORTER_PORT:?}" "${SSH_USER:?}"

export DEBIAN_FRONTEND=noninteractive
APT="apt-get -o DPkg::Lock::Timeout=600 -y -qq"
systemctl disable --now unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer || true

# Same kernel tuning as the prod MSAB launch template, so the box measures like one.
cat > /etc/sysctl.d/90-vr03-msab.conf <<'EOF'
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.core.rmem_max = 26214400
net.core.wmem_max = 26214400
net.core.rmem_default = 1048576
net.core.wmem_default = 1048576
fs.file-max = 1048576
net.ipv4.tcp_keepalive_time = 60
net.ipv4.tcp_keepalive_intvl = 10
net.ipv4.tcp_keepalive_probes = 6
net.netfilter.nf_conntrack_max = 1048576
EOF
modprobe nf_conntrack || true
sysctl -e -p /etc/sysctl.d/90-vr03-msab.conf
cat > /etc/security/limits.d/90-vr03.conf <<'EOF'
* soft nofile 1048576
* hard nofile 1048576
root soft nofile 1048576
root hard nofile 1048576
EOF
iptables -t raw -A PREROUTING -p udp --dport "${MEDIASOUP_RTC_MIN_PORT}:${MEDIASOUP_RTC_MAX_PORT}" -j NOTRACK
iptables -t raw -A OUTPUT -p udp --sport "${MEDIASOUP_RTC_MIN_PORT}:${MEDIASOUP_RTC_MAX_PORT}" -j NOTRACK

$APT update
$APT install ca-certificates curl ethtool
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
# shellcheck source=/dev/null
. /etc/os-release
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
  > /etc/apt/sources.list.d/docker.list
$APT update
$APT install "docker-ce=${DOCKER_CE_VERSION}" "docker-ce-cli=${DOCKER_CE_VERSION}" containerd.io docker-buildx-plugin
systemctl enable --now docker

docker rm -f "$REDIS_CONTAINER" >/dev/null 2>&1 || true
docker run -d --name "$REDIS_CONTAINER" --restart unless-stopped --network host "$REDIS_IMAGE" \
  redis-server --bind 127.0.0.1 --port "$REDIS_PORT" --save '' --appendonly no
for _ in $(seq 1 30); do
  grep -q PONG <<<"$(docker exec "$REDIS_CONTAINER" redis-cli -p "$REDIS_PORT" ping 2>/dev/null || true)" && break
  sleep 2
done
grep -q PONG <<<"$(docker exec "$REDIS_CONTAINER" redis-cli -p "$REDIS_PORT" ping)"

# Bot-box Prometheus scrapes this over the private IP; the SG admits only the SG itself.
install_node_exporter ":${NODE_EXPORTER_PORT}"

install -d -m 0700 "${BOX_MSAB_ENV_DIR:?}"
touch "$BOX_STATE_DIR/ready"
echo "vr03 msab user-data done"
