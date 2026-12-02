import { createMuteHandler } from "./mute-unmute.factory.js";
import { Errors } from "@src/shared/errors.js";

export const muteSeatHandler = createMuteHandler({
  event: "seat:mute",
  muted: true,
  failError: Errors.MUTE_FAILED,
  producerAction: "pause",
  logAction: "muted",
  producerLogAction: "paused (server-side mute)",
});
