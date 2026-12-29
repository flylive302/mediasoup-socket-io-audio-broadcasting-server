# FlyLive headless real-media load harness (epic 3b · ticket 34)

Drives a fleet of **real-media** headless clients — real Opus encode (speakers push 48 kHz PCM
through libwebrtc) and real decode (listeners run an `RTCAudioSink` per consumed leg, so RTCP
receiver reports flow back to the SFU) — against a **dedicated load-test environment**, ramping
rooms × listeners on a schedule and recording epic 2's audio SLO queries next to throughput at
every step.

Source of truth for every gate and threshold:
[`docs/reference/audio-slo-and-load-test-queries.md`](../../../docs/reference/audio-slo-and-load-test-queries.md).
`src/queries.mjs` transcribes it; **never edit a threshold here without editing the doc.**

## Production is impossible by construction

`src/guard.mjs` refuses to start unless ALL of:

1. Target hostname is **not** `*.flyliveapp.com` / `*.flylive.app` / the prod box name (hard-coded
   deny-list, not configurable).
2. `config.target.environmentName === "load-test"` (explicit declaration).
3. `LOAD_HARNESS_ALLOW_TARGET=<exact hostname>` is exported for the run (positive handshake, no
   default, no wildcard).

Bot JWTs are minted locally from `LOAD_JWT_SECRET` — the load-test environment's own secret. The
production secret never enters this tool.

## Environment prerequisites (the run is VOID without them)

| Prerequisite | Why |
|---|---|
| MSAB instance(s) with epic 2 metrics live, scraped by a Prometheus the harness can query (`config.prometheus.url`) | The harness records V1–V4 / Q1–Q17 / G1–G2 / R1–R6 every step; guards empty ⇒ VOID |
| **`honor_labels = true`** in the scrape config | MSAB publishes its own `region`/`instance` on the six audio series; without it the scraper renames them `exported_*` and the queries read the wrong labels |
| **node_exporter on the MSAB box(es)**, scraped by the same Prometheus | `process_cpu_seconds_total` covers the Node main process only; mediasoup's C++ workers appear in NO exported series. Without host CPU the run reads an idle box while workers saturate |
| **Real loss/delay on the bot→SFU path** (different network, or `tc netem` on the bot host, e.g. `tc qdisc add dev eth0 root netem delay 40ms 10ms loss 0.5%`) | A clean same-LAN fleet reports RTT≈0 / loss≈0 → pre-flight **V4 fails → RTP verdict VOID, not passed** |
| `CORS_ORIGINS` on the target MSAB includes `config.target.origin` | The handshake rejects unknown Origins before auth |
| `LARAVEL_API_URL` on the target MSAB pointed at a **load-test backend or stub** (never prod) | Seat persistence and event push are HTTP side effects; a prod-pointed URL would create real side effects |
| `JWT_SECRET` on the target MSAB = `LOAD_JWT_SECRET` given to the harness | Bots mint their own tokens |
| Bot host sized for the fleet | libwebrtc runs native threads per peer; spread bots via `fleet.processes` and multiple bot hosts if needed |
| **`config.target.region` = the value MSAB actually puts on the `region` label** | See below — wrong value ⇒ every audio query matches nothing ⇒ VOID, not FAIL |

### 🔴 `config.target.region` — the one value that silently voids a run

The gate catalog in `src/queries.mjs` is transcribed from the SLO doc verbatim, `region="bom"`
literal included, because the doc is the source of truth. The doc's §10 then says to **substitute**
that token for whatever the environment emits — `src/queries.mjs` does the substitution at query
time from `config.target.region`.

`bom` is Vultr-era naming. On AWS, MSAB labels the six audio series with `config.AWS_REGION`
(`src/domains/media/quality/qualityPublisher.ts:36`), which defaults to **`ap-south-1`**. With
`honor_labels: true` the scraper keeps MSAB's own value, so a stale `bom` matches **zero series** —
V2/V3 come back empty, the step is **VOID**, and the ramp stops having measured nothing.

Derive it, never assume it — the six audio series only appear once audio has actually flowed, so
run this while a room is live:

```bash
curl -s -H "X-Internal-Key: $LARAVEL_INTERNAL_KEY" http://<host>:3030/metrics/prometheus \
  | grep -o 'region="[^"]*"' | sort -u
```

`run.mjs` refuses to start without `config.target.region`, so this fails at second 0 rather than
after a full `holdSeconds`.

### ⛔ Target the instance IP, never the staging DNS name

`audio.staging.flyliveapp.com` ends in a deny-listed suffix, so `src/guard.mjs` **refuses it** —
correctly, and by design. Every config here targets the raw public IP. Re-derive it per campaign;
it changes whenever the instance is replaced:

```bash
aws ec2 describe-instances --region ap-south-1 \
  --filters Name=tag:Environment,Values=staging Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].PublicIpAddress' --output text
```

## Usage

```bash
cd scripts/load-harness
npm install                      # socket.io-client, mediasoup-client, @roamhq/wrtc
cp config.example.json config.json   # edit target/prometheus/ramp
export LOAD_HARNESS_ALLOW_TARGET=10.20.1.50
export LOAD_JWT_SECRET=<load-test env JWT secret>
node run.mjs --config config.json          # or --dry-run to validate config + guard
```

Each ramp step: scale the fleet up → hold `holdSeconds` (≥600 — §7.0 rule 4: a level only counts
after 10 sustained minutes) → query all gates + readouts → record. The ramp stops at the first
FAIL (the knee: highest fully-passing step) or VOID (broken telemetry — fix the environment).

### Two entry points, and which to use

| Script | Gates | Needs Prometheus | Use it for |
|---|---|---|---|
| `run.mjs` | evaluated | **yes** — unreachable ⇒ hard crash *after* the hold, and **no `SUMMARY.md` is written** | the real thing: any run whose verdict you intend to cite |
| `smoke-run.mjs` | **skipped** — verdict is the literal string `SMOKE (…)` | no | proving fleet connectivity when telemetry isn't wired yet |

`smoke-run.mjs` is a copy of `run.mjs` with the `evaluateStep` call replaced by a hardcoded SMOKE
verdict. It never stops early, because the SMOKE string matches neither `FAIL` nor `VOID`.

⚠️ Nothing in `run-meta.json` records **which** script produced a run — only `config` and `argv`.
The sole marker is the verdict string inside `steps.jsonl` / `SUMMARY.md`. When comparing runs for
ticket 10, check the verdict before trusting a row.

### Shipped configs

| File | Load | Notes |
|---|---|---|
| `config.example.json` | full ramp | the template; edit a copy |
| `config.smoke.json` | 1 room × 2 listeners | the 2026-08-11 connectivity smoke; Prometheus URL is a dead port on purpose |
| `config.loadgen-2x10.json` | 2 rooms × 10 listeners (24 bots) | ticket 08 AC#3, against AWS staging from the loadgen box |

🔴 **Never set `fleet.userIdBase`.** `run.mjs:97` reads
`config.fleet?.userIdBase ?? 9_000_000 + id`, and `+` binds tighter than `??` — so *setting* the
field pins the whole fleet to one identical JWT id, while *omitting* it is what gives each bot a
unique one. `config.smoke.json` sets it (4 bots, survived); `config.loadgen-2x10.json` omits it.

## Output — the run directory is the deliverable

`runs/<timestamp>/`:

- `run-meta.json` — config + invocation, so a second run (e.g. against a different instance size,
  ticket 35) is directly comparable.
- `steps.jsonl` — one line per step: fleet throughput (bots, consumers, decoded frames, join
  p50/p95, errors) **and** the full SLO evaluation, side by side.
- `SUMMARY.md` — human table, one row per step: load, R1 listener legs, verdict, first failing
  gate, join p95, event-loop lag, CPU — plus the computed knee.

## Harness self-checks (never loosen — fix the harness)

- **Q11** (`media_room_gate_rejections`) non-zero ⇒ a bot touched media before its `room:join`
  ack. Harness bug.
- **Q12** (`socket_event_budget_exceeded`) non-zero ⇒ the fleet flooded signaling (or the budget
  is genuinely too tight — human call). `staggerMs` exists for this.
- `audioFramesReceived` in the fleet stats is the harness's own proof that audio was actually
  decoded, not just signaled.

## Video and join-cost modes (video-rooms ticket 03)

Two more runners on the same guard, token and `runs/` layout. The audio files (`run.mjs`,
`smoke-run.mjs`, `src/bot.mjs`, `src/fleet-worker.mjs`, `src/recorder.mjs`, `src/queries.mjs`)
are unchanged.

| Script | What it drives | Gates |
|---|---|---|
| `run-video.mjs` | per Room: 1 Host (synthetic camera → real libwebrtc VP8 encode + Opus) and N Viewers consuming picture + sound; `canariesPerRoom` of them decode and count frames | ticket 03's stop rule (`src/video-queries.mjs`); without Prometheus the verdict is `SMOKE (…)` and the host gates are not read |
| `run-join-cost.mjs` | one ordinary Audio Room topped up to each step's `members`, signaling only (`room:join`, no media) | none stop it; join p95 > 1 s is flagged |
| `bot-cpu-probe.mjs` | 1 Host + N Viewers per variant (`viewer`, `canary`) in fresh processes | none — prints bot vCPU per Viewer, loss, decoded fps, the Host's layers |

```bash
export LOAD_HARNESS_ALLOW_TARGET=<host> LOAD_JWT_SECRET=<secret>
export LOAD_INTERNAL_KEY=<target's LARAVEL_INTERNAL_KEY>   # optional: Q11/Q12 read straight from MSAB
node run-video.mjs --config config.video-ramp-480p-c7i-xlarge.json --dry-run   # prints the LARAVEL_API_URL the stub must answer on
node run-video.mjs --config config.video-ramp-480p-c7i-xlarge.json
node run-join-cost.mjs --config config.join-cost-c7i-xlarge.json
node bot-cpu-probe.mjs --config config.video-smoke-480p.json --viewers 40 --processes 2
```

### HLS tier mode

A config with `"hls": { "webrtcViewerLimit": N }` checks that each Room's first N Viewers are put on WebRTC and the rest watch HLS (`config.video-hls-smoke.json`; `--dry-run` prints the target env, and N there must be the target's limit). Viewers join one at a time; an HLS Viewer (`src/hls-viewer.mjs`) makes no transport and downloads the top variant's segments. A step fails when the acked split differs from the expected one, an HLS Viewer has no segment by the end of the hold, or any HLS Viewer went more than 6 s without a new segment. The first step (at N) must show no packager and no HLS Viewer: the harness checks the Viewers, you check on the target that no packager started. Per-Viewer WebRTC figures divide by WebRTC Viewers only. A step VOID only for a clock step or freeze does not stop this ramp. Live delay compares the bot box's clock with the packager's.

### How a video run works

Since ticket 09 MSAB asks Laravel who owns a Room and what kind it is. The harness answers in Laravel's place:

1. `src/laravel-stub.mjs` serves MSAB's internal routes (`getRoomData`, Go Live lookup, member role, status/heartbeat/pin writes) and checks `X-Internal-Key`. Local: `LARAVEL_INTERNAL_KEY=<key> node src/laravel-stub.mjs`, then start MSAB with `LARAVEL_API_URL=http://127.0.0.1:3040` (or `LARAVEL_STUB_PORT`), the same key, and `LIVESTREAM_VIDEO_ENABLED=true`.
2. `run-video.mjs` (with `LOAD_INTERNAL_KEY` = that key) POSTs each Room's owner to the stub at `http://<target.url host>:<stub port>` before the Host joins. A registered Room is `kind: 'livestream'`; Go Live allows only its owner (others get `not_room_owner`).
3. The Host bot joins as that owner, takes Seat 0 (`seat:take`), then produces Opus and VP8. Viewers join as before.

Livestream joins are flat by design: no `room:userJoined` roster is sent, so join cost does not grow with Room size. `config.join-cost-c7i-xlarge.json` targets an ordinary Audio Room (the stub answers `kind: 'audio'` for any Room it holds no owner for), so it still measures the Audio join path; do not expect its curve to say anything about Livestream joins.

### Livestream join cost and the entry cap (video-rooms ticket 38)

`config.join-cost-livestream-smoke.json` sets `"livestream": true`: `run-join-cost.mjs` registers the Room's owner (id 8,000,000, outside the joiners' range) with the stub via `src/stub-owner.mjs` (shared with `run-video.mjs`), so the Room answers `kind: 'livestream'`. Joins succeed without the owner present, so no owner bot is used. The Room id carries the run timestamp: MSAB dedupes entries per (Room, user) for 300 s, so a reused id would receive no entries and fake a pass.

```bash
KEY=$(openssl rand -hex 24)
LARAVEL_INTERNAL_KEY=$KEY LARAVEL_STUB_PORT=3140 node src/laravel-stub.mjs
# MSAB (repo root): LIVESTREAM_VIDEO_ENABLED=true LIVESTREAM_ENTRY_MAX_PER_SEC=2 LARAVEL_API_URL=http://127.0.0.1:3140 LARAVEL_INTERNAL_KEY=$KEY ...
LOAD_HARNESS_ALLOW_TARGET=<host> LOAD_JWT_SECRET=<secret> LOAD_INTERNAL_KEY=$KEY LARAVEL_STUB_PORT=3140 \
  node run-join-cost.mjs --config config.join-cost-livestream-smoke.json
```

The first joiner is the one observer that records every `livestream:entry`. SUMMARY.md adds, per step: eligible joiners (profile has `entry_animation_id` or `slides_id`, read from the same deterministic token; the observer itself is excluded because MSAB never sends a sender its own entry), received by the observer, dropped, max entries in any sliding 1 s, burst seconds (first to last join ack), and a cap verdict. `livestreamEntryMaxPerSec` (default 2) must equal MSAB's `LIVESTREAM_ENTRY_MAX_PER_SEC`.

**PASS** when max in any sliding 1 s is at most 2 x cap (MSAB's window is fixed and starts at its first entry, so two windows can straddle one sliding second), AND received is at most cap x (ceil(burst s) + 1), AND dropped > 0 whenever eligible > cap x burst s. Otherwise FAIL.

Livestream joins are flat by design: the ack carries no roster (0 participants, constant size) and `room:userJoined` is not fanned out, so the userJoined columns read 0.

### Modes

Sizes and bitrates copy the spike page's sender (frontend `composables/livestream/spikeEncodings.ts`).

| `mode` | Host sends | Why |
|---|---|---|
| `360p` | 360×640, max 600 kbps | spike page size |
| `480p` | **540×960**, max 1.2 Mbps | the spike page's default, ticket 02's measured size and simulcast's top layer — so single-480p and simulcast describe the same picture. 480×854 is not a size the phone sends |
| `simulcast` | 2 layers, r0 270×480 (300 kbps) + r1 540×960 (1.2 Mbps), `L1T3` | ticket 02's verdict |

wrtc (`@roamhq/wrtc` 0.8) does real simulcast: the offer carries `a=rid:r0/r1` + `a=simulcast:send r0;r1`,
both layers encode at 30 fps and MSAB's simulcast consumer forwards them. The synthetic picture
matters: per-pixel random texture, or a block moving an odd number of pixels, made VP8 drop r0 to
~20 fps (see the comment in `src/video.mjs`).

🔴 **A wall-clock step on the bot box wrecks simulcast — and the local WSL VM steps every 33 s.**
The local WSL2 VM's wall clock jumps ~0.75–1 s forward every 33.0 s (the monotonic clock does not;
`date` vs `performance.now()` shows it on an idle box). Every step is followed within 2 s by a
bandwidth-estimate collapse on **every** Viewer transport at once (1.6 Mbps → 50–300 kbps), and
the estimate then takes ~3–30 s to climb back. Simulcast Viewers follow the estimate down to r0, or
to nothing, and ask for a keyframe at each switch — that was the "choppy simulcast" (canary 3–27 fps,
~1 PLI / 3 s). Single-layer 360p/480p see the same collapses but forward every packet anyway, so
they still decode 30 fps. Not MSAB: the 128 kbps `initialAvailableOutgoingBitrate` start was
tested and ruled out (the estimate reaches 1.6 Mbps within ~1 s either way; a 1 Mbps start
changed nothing). `run-video.mjs` therefore watches the clocks in the controller and in every bot process
(`src/bot-box-time.mjs`): a wall-clock step ≥ 50 ms, or any bot process freezing ≥ 250 ms, from
30 s before the hold to its end makes the step **VOID**; a gate that also tripped is still recorded. Local simulcast
smoke runs read VOID for this reason; simulcast fps / layer / bytes figures come from the run-day
bot box only.

### What each step records (`steps.jsonl`, `SUMMARY.md`)

| Figure | Source |
|---|---|
| Viewer video / audio loss % | receiver `getStats()` inbound-rtp, **our consumers' SSRCs only** (see trap below) |
| kbps and GB per Viewer-hour, $ vs the PRD table | transport `bytesReceived` (all the SFU sent: media, RTX, probation padding, RTCP) × $0.1093/GB |
| Canary decoded fps + share of frames per decoded size | `RTCVideoSink` — the size split shows which simulcast layer Viewers really got |
| MSAB host CPU, per core, busiest worker core, memory, tx bytes, routers per worker | node_exporter + MSAB via Prometheus, averaged over the hold |
| vCPU and MiB per 100 Viewers | host figures minus the idle baseline taken before step 0 |
| Join p50 / p95 / p99 | the bots' own `room:join` ack times, this step's joins only |
| Bot box CPU %, bot vCPU per Viewer | `os.cpus()` / `process.cpuUsage()` of the bot processes |
| Q11 / Q12 | MSAB `/metrics/prometheus` read directly (needs `LOAD_INTERNAL_KEY`), plus `queries.mjs`'s Q11–Q13 when Prometheus is set |

Stop rule (ticket 03, `src/video-queries.mjs` — separate from the audio SLO catalog): host CPU ≥ 70 %
or any worker core ≥ 85 % · video loss > 1 % · join p95 > 1 s · event-loop lag p99 > 50 ms → FAIL;
bot box CPU > 70 %, or a bot-box wall-clock step ≥ 50 ms / bot process freeze ≥ 250 ms from 30 s
before the hold to its end → **VOID**, with any gate that also tripped still recorded (the generator was the limit). The highest PASS step held ≥ 10 min ÷ 3
workers is the Viewers-per-worker figure.

🔴 **mediasoup's RTP probator shows up as phantom loss.** MSAB's consumers send probation padding
on SSRC 1234. libwebrtc opens an unsignaled inbound stream for it and reports its gaps as
`packetsLost` plus ~1 PLI/s, which reads as 1–3 % loss (21 % in simulcast) on a clean loopback.
`src/video-bot.mjs` counts only SSRCs from our own consumers' `rtpParameters`; never sum every
inbound-rtp entry.

### Video producer ids reach late Viewers out of band

The `room:join` ack lists audio producers only; `video:newProducer` goes to sockets already in the
Room. So `run-video.mjs` adds each Room's Host first, takes its producer id from the Host bot's own
`video:produce` ack, and hands it to every Viewer that joins later. MSAB still gates every
`video:consume` as for a real client; only discovery is harness-side.

### Bot box sizing — every wrtc Viewer decodes

libwebrtc decodes every received video stream whether or not a sink is attached (non-canary
Viewers report `framesDecoded` ≈ 30 fps; `track.enabled = false` does not stop it either). So there
is no cheap "no-decode" Viewer: the canary only adds the sink's frame copy. Measured with
`bot-cpu-probe.mjs` (40 Viewers in 2 processes, 60 s, local 20-core box, 2026-12-15):

| Mode | Viewer (no sink) vCPU | Canary vCPU | Host vCPU | 1,000 Viewers busy | box at 70 % |
|---|---|---|---|---|---|
| 360p | 0.064 | 0.082 | 0.24 | 64 vCPU | ≥ 92 vCPU |
| 480p | 0.116 | 0.178 | 0.46 | 116 vCPU | ≥ 166 vCPU |
| simulcast | 0.055 * | 0.060 * | 0.46 | 55–116 * vCPU | ≥ 79–166 * vCPU |

\* Simulcast Viewers in this probe sat mostly on r0 (≈ 15–18 fps decoded, ~0.45 Mbps — the WSL clock-step artifact above), so the low
figure is r0's cost; a Viewer on r1 costs what a 480p Viewer does. Size the box from the 480p row.

`run-video.mjs --dry-run` prints the box a config's top step needs from these figures (simulcast
uses the 480p figure). A c7i.48xlarge (192 vCPU) carries about 2,100 Viewers at 360p and 1,150 at
480p under 70 %; the ramp configs' later steps go past that on purpose and will read VOID unless
the bots are split across boxes (not built — see the report). EC2 quota
in ap-south-1 read 2026-12-15: spot vCPU (`L-34B43A08`) 512, on-demand (`L-1216C47A`) 128.

### Video and join-cost configs

| File | Load | Notes |
|---|---|---|
| `config.video-smoke-{360p,480p,simulcast}.json` | 1 Room × (1 Host + 6 Viewers, 2 canaries), 150 s | local MSAB, no Prometheus; prefixes `vr03sm360` / `vr03sm480` / `vr03smsim` |
| `config.video-hls-smoke.json` | 1 Room, 3 → 6 Viewers, WebRTC limit 3, 120 s holds | local MSAB with the HLS tier on, no Prometheus; prefix `vr18hls` |
| `config.video-ramp-{360p,480p,simulcast}-c7i-xlarge.json` | 6 Rooms, 17 → 700 Viewers per Room (102 → 4,200 Viewers), 600 s holds | run day; identical steps, own prefix each (`vr03v360`, `vr03v480`, `vr03vsim`) |
| `config.join-cost-smoke.json` | 10 → 25 → 50 members | local |
| `config.join-cost-livestream-smoke.json` | 50 → 300 members at 20 joins/s, Livestream Room, entry-cap verdict | local (needs stub) |
| `config.join-cost-c7i-xlarge.json` | 100 → 500 → 1,000 members at 10 joins/s | run day; prefix `vr03join` |

All of them omit `fleet.userIdBase`; `run-video.mjs` and `run-join-cost.mjs` refuse a config that sets it.

### Run-day prerequisites (on top of the audio ones above)

| Prerequisite | Why |
|---|---|
| Target MSAB has `LIVESTREAM_VIDEO_ENABLED=true` and `LARAVEL_API_URL` pointing at `src/laravel-stub.mjs` (same key as `LOAD_INTERNAL_KEY`) | since video-rooms ticket 09 a Room gets video only when Laravel's `getRoomData` says `kind: 'livestream'`, and only its owner on Seat 0 who passes the Go Live lookup can send. The stub answers both; `run-video.mjs` registers each Host as its Room's owner before the Host joins. Any Room the stub has no owner for (the join-cost Room) answers as an ordinary Audio Room |
| A test image built from `work` (the spike code is not on `master`), under its own non-`sha-` tag | the ECR repo is immutable and keeps only the last 10 `sha-` tags |
| Bot box sized from the table above | a step the box cannot carry is VOID |
| Watch the MSAB box's network allowance | c7i.xlarge has a ~1.56 Gbps baseline; at ~1.3 Mbps per 480p Viewer that is ~1,200 Viewers. Read `ethtool -S <iface> \| grep allowance` on the box after each step — shaping shows as Viewer loss (VG3) |
| One `roomPrefix` per campaign; never two runs at once | Rooms collide silently (gotchas `aws-ops.md`) |

## Run day (ticket 03) — launch and destroy

`run-day/launch.sh` and `run-day/destroy.sh` make and remove two throwaway boxes in the **prod
account**, isolated from prod: the account's default VPC, one subnet (`VR03_AZ`, default
`ap-south-1a`), their own SG, and the tag `Purpose=vr03-loadtest` on every resource. No IAM, ECR,
terraform, Route53, ELB or SSM write. Constants and pinned versions live once in `run-day/lib.sh`.
Ids, IPs, the image tag, the generated secrets and the SSH key live in `runs/run-day/` (gitignored, 0600).

| Box | Type | Runs |
|---|---|---|
| `vr03-loadtest-msab` | c7i.xlarge, on-demand | the test image (3 workers, WebRtcServer ports 10000–10002), Redis on 127.0.0.1, node_exporter |
| `vr03-loadtest-bots` | c7i.48xlarge, one-time spot | the harness, Node 22, Prometheus on 127.0.0.1:9090, node_exporter |

Prerequisites: AWS CLI v2 with the `flylive-prod` profile in `~/.aws`; `git`, `ssh`, `ssh-keygen`,
`openssl`, `curl`, Node ≥ 22; `npm ci` already run in this folder (`start-msab` runs the video
configs' `--dry-run` locally, which loads wrtc). Local docker is not needed. The scripts refuse an
`AWS_PROFILE` or `AWS_REGION` other than `flylive-prod` / `ap-south-1`.

Run each step on its own and paste its `PROOF` line before the next. Paths below are from the
repo root; the scripts work from any folder.

1. `scripts/load-harness/run-day/launch.sh preflight` — read-only: account, default VPC and
   subnet, AMI (Ubuntu 24.04 from the public SSM parameter), on-demand and spot vCPU headroom vs
   need, operator IP, and 0 existing `Purpose=vr03-loadtest` resources. Then
   `export VR03_CONFIRM_ACCOUNT=<the account id it printed>` — every later step except `status`
   stops without it.
2. `launch.sh network` — SG `vr03-loadtest-sg` (all traffic from itself, tcp 22 from your IP /32,
   nothing else) and key pair `vr03-loadtest-key` (made locally with `ssh-keygen`; only the public
   key goes to AWS). Proof lists the ingress rules. If your IP changes later, run it again: it adds
   the new /32.
3. `launch.sh msab` — proof: instance id, private/public IP, docker, Redis `PONG`, node_exporter 200.
4. `launch.sh bots` — proof: spot request id, 192 vCPUs, Node version, Prometheus and node_exporter
   200. Spot capacity errors: `destroy.sh`, then start again with another `VR03_AZ`.
5. `launch.sh image work` — the test image is built **on the MSAB box** from
   `git archive` of the landed `work` commit, tagged `flylive-msab:loadtest-vr03-<sha8>`. Never a
   `sha-` tag, never pushed to ECR. A ref without `src/domains/media/room-media-profile.ts` (the
   spike code) is refused. Proof: tag, commit, image id.
6. `launch.sh start-msab` — writes the MSAB env file over SSH (0600) and starts the container.
   It also ships `src/laravel-stub.mjs` and starts it as container `laravel-stub` (MSAB image, host
   network, port from the stub's `DEFAULT_STUB_PORT`); MSAB's `LARAVEL_API_URL` points at it and the
   step fails unless the stub answers 401 without the key. `MEDIASOUP_ANNOUNCED_IP` is the MSAB **private** IP,
   so bots stay on the private path. Proof: `/health`, ports 10000–10002 udp+tcp listening, stub URL.
7. `launch.sh harness` — ships this folder (no `node_modules`, `runs/`, `.env*` or local `config.json`), runs `npm ci` on the
   bot box, rewrites `target.url` in every `config.*-c7i-xlarge.json` **on the box** from
   `http://PATCH-ME-ON-BOX:3030` to `http://<msab-private-ip>:3030` (it fails unless the placeholder
   is found exactly once per file), writes `~/vr03.env` (0600), and writes the Prometheus config
   (5 s scrape, `honor_labels`, `X-Internal-Key` from a 0600 file). Proof: Prometheus targets `3/3`
   up and the `region` label values include `ap-south-1`. The bot box's own node_exporter carries
   `region="loadgen-bots"`, because `src/video-queries.mjs` reads MSAB host CPU from every
   node_exporter series with `region="ap-south-1"`.
8. `launch.sh status` — read-only: tagged resources, `state.env`, MSAB `/health`, and the ssh/scp
   commands for both boxes.

Run on the bot box (ssh command from `status`), inside `tmux` so a dropped SSH session does not
kill a two-hour ramp. One run at a time:

```bash
tmux new -s vr03
cd ~/load-harness && source ~/vr03.env
node run-video.mjs --config config.video-ramp-480p-c7i-xlarge.json --dry-run
node run-video.mjs --config config.video-ramp-360p-c7i-xlarge.json
node run-video.mjs --config config.video-ramp-480p-c7i-xlarge.json
node run-video.mjs --config config.video-ramp-simulcast-c7i-xlarge.json
node run-join-cost.mjs --config config.join-cost-c7i-xlarge.json
```

After each step, read the MSAB box's network allowance (`ethtool -S ens5 | grep allowance` on the
MSAB box; check the name with `ip -br link`).

Copy the results back before destroying (the exact line is printed by `status`):

```bash
scp -i scripts/load-harness/runs/run-day/vr03-loadtest.pem -o IdentitiesOnly=yes \
  -o UserKnownHostsFile=scripts/load-harness/runs/run-day/known_hosts \
  -r ubuntu@<bots-public-ip>:load-harness/runs scripts/load-harness/runs/from-bots-<date>
```

Then tear down:

```bash
VR03_CONFIRM_ACCOUNT=<account id> scripts/load-harness/run-day/destroy.sh
```

It finds ids **only** by the `Purpose=vr03-loadtest` tag, re-reads each id's tag before deleting it,
and then: cancel spot requests → terminate instances → wait terminated → delete leftover volumes
and network interfaces → delete the SG → delete the key pair and the local pem. Only when every
count is 0 does it also remove the local `jwt.secret`, `internal.key` and `state.env`. It is safe to run
again. Paste its table and its last line; every count must be 0
(`PROOF destroy: all counts 0 …`). Any other ending exits non-zero: run it again.

## What this tool does not do

- It does not choose an instance size or draw conclusions — that's ticket 35.
- It has no unit tests by design (spec Testing Decisions): the recorded run is the artifact.
- It is excluded from the server's lint/typecheck/test surface (standalone package under
  `scripts/`).
