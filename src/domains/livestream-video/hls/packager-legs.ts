import type * as mediasoup from "mediasoup";
import type { MixerPortRegistry } from "@src/domains/broadcast/index.js";
import { packagerRtpCapabilities, type RtpLeg } from "./video-hls-pipeline.js";

const LOCALHOST = "127.0.0.1";

interface OpenLeg {
  transport: mediasoup.types.PlainTransport;
  consumer: mediasoup.types.Consumer;
  rtp: RtpLeg;
}

/** The Host's picture and sound, sent as plain RTP to local ports for ffmpeg. */
export interface PackagerLegs {
  video: RtpLeg;
  audio: RtpLeg | null;
  /** Call once ffmpeg listens: until then nothing is sent. */
  resume(): Promise<void>;
  requestKeyframe(): Promise<void>;
  onKeyframeSent(listener: () => void): void;
  close(): void;
}

export async function openPackagerLegs(
  router: mediasoup.types.Router,
  inputs: { videoProducerId: string; audioProducerId: string | null },
  ports: MixerPortRegistry,
): Promise<PackagerLegs> {
  const usedPorts: number[] = [];
  const transports: mediasoup.types.PlainTransport[] = [];
  const close = () => {
    for (const transport of transports.splice(0)) transport.close();
    for (const port of usedPorts.splice(0)) ports.release(port);
  };

  const openLeg = async (producerId: string): Promise<OpenLeg> => {
    const port = ports.allocate();
    usedPorts.push(port);
    const transport = await router.createPlainTransport({
      listenInfo: { protocol: "udp", ip: LOCALHOST },
      // ffmpeg lines sound up with picture from the sender reports, on a port of their own.
      rtcpMux: false,
      comedia: false,
    });
    transports.push(transport);
    await transport.connect({ ip: LOCALHOST, port, rtcpPort: port + 1 });
    const consumer = await transport.consume({
      producerId,
      rtpCapabilities: packagerRtpCapabilities(router.rtpCapabilities),
      paused: true,
    });
    const codec = consumer.rtpParameters.codecs[0];
    if (!codec) throw new Error("Packager leg has no codec");
    const { payloadType, clockRate, channels } = codec;
    return { transport, consumer, rtp: { port, payloadType, clockRate, channels } };
  };

  try {
    const video = await openLeg(inputs.videoProducerId);
    const audio = inputs.audioProducerId === null ? null : await openLeg(inputs.audioProducerId);
    return {
      video: video.rtp,
      audio: audio?.rtp ?? null,
      async resume() {
        await audio?.consumer.resume();
        await video.consumer.resume();
      },
      requestKeyframe: () => video.consumer.requestKeyFrame(),
      onKeyframeSent(listener) {
        video.consumer.on("trace", ({ type }) => {
          if (type === "keyframe") listener();
        });
        void video.consumer.enableTraceEvent(["keyframe"]).catch(() => undefined);
      },
      close,
    };
  } catch (err) {
    close();
    throw err;
  }
}
