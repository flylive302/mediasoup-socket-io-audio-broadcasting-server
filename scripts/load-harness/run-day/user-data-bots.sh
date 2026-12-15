# shellcheck shell=bash
# cloud-init body for the vr03 bot box. launch.sh prepends the constants header
# (render_user_data in lib.sh) — run alone, the ${VAR:?} checks stop it.
# Installs Node (official tarball, pinned + checksum), node_exporter and Prometheus
# on 127.0.0.1. The scrape config and the metrics key arrive later over SSH
# (`launch.sh harness`); until then Prometheus runs with no scrape jobs.
set -euo pipefail
exec > >(tee -a "${BOX_USER_DATA_LOG:?}") 2>&1
mkdir -p "${BOX_STATE_DIR:?}"
trap '[ "$?" -eq 0 ] || touch "$BOX_STATE_DIR/failed"' EXIT

: "${NODE_VERSION:?}" "${NODE_SHA256:?}" "${PROMETHEUS_VERSION:?}" "${PROMETHEUS_SHA256:?}"
: "${PROMETHEUS_PORT:?}" "${BOX_PROM_CONFIG:?}" "${NODE_EXPORTER_PORT:?}"

export DEBIAN_FRONTEND=noninteractive
APT="apt-get -o DPkg::Lock::Timeout=600 -y -qq"
systemctl disable --now unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer || true

# Thousands of wrtc peers: UDP buffers and fds as on the MSAB box.
cat > /etc/sysctl.d/90-vr03-bots.conf <<'EOF'
net.core.rmem_max = 26214400
net.core.wmem_max = 26214400
net.core.rmem_default = 1048576
net.core.wmem_default = 1048576
fs.file-max = 1048576
EOF
sysctl -e -p /etc/sysctl.d/90-vr03-bots.conf
cat > /etc/security/limits.d/90-vr03.conf <<'EOF'
* soft nofile 1048576
* hard nofile 1048576
EOF

$APT update
$APT install ca-certificates curl xz-utils tmux

node_tar="node-v${NODE_VERSION}-linux-x64.tar.xz"
curl -fsSL -o "/tmp/$node_tar" "https://nodejs.org/dist/v${NODE_VERSION}/$node_tar"
echo "${NODE_SHA256}  /tmp/$node_tar" | sha256sum -c -
tar -xJf "/tmp/$node_tar" -C /opt
for bin in node npm npx; do
  ln -sf "/opt/node-v${NODE_VERSION}-linux-x64/bin/$bin" "/usr/local/bin/$bin"
done
node --version

install_node_exporter "127.0.0.1:${NODE_EXPORTER_PORT}"

prom_tgz="prometheus-${PROMETHEUS_VERSION}.linux-amd64.tar.gz"
curl -fsSL -o "/tmp/$prom_tgz" \
  "https://github.com/prometheus/prometheus/releases/download/v${PROMETHEUS_VERSION}/$prom_tgz"
echo "${PROMETHEUS_SHA256}  /tmp/$prom_tgz" | sha256sum -c -
tar -xzf "/tmp/$prom_tgz" -C /opt
prom_dir="/opt/prometheus-${PROMETHEUS_VERSION}.linux-amd64"
install -m 0755 "$prom_dir/prometheus" /usr/local/bin/prometheus
install -m 0755 "$prom_dir/promtool" /usr/local/bin/promtool
id prometheus >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin prometheus
install -d -o prometheus -g prometheus -m 0750 "$(dirname "$BOX_PROM_CONFIG")" /var/lib/prometheus
cat > "$BOX_PROM_CONFIG" <<EOF
global:
  scrape_interval: ${SCRAPE_INTERVAL}
scrape_configs: []
EOF
chown prometheus:prometheus "$BOX_PROM_CONFIG"
cat > /etc/systemd/system/prometheus.service <<UNIT
[Unit]
Description=Prometheus ${PROMETHEUS_VERSION}
After=network-online.target

[Service]
User=prometheus
ExecStart=/usr/local/bin/prometheus --config.file=${BOX_PROM_CONFIG} --storage.tsdb.path=/var/lib/prometheus --storage.tsdb.retention.time=7d --web.listen-address=127.0.0.1:${PROMETHEUS_PORT}
Restart=always

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now prometheus

touch "$BOX_STATE_DIR/ready"
echo "vr03 bots user-data done"
