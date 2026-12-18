import type { LaravelClient, RoomKind } from "@src/integrations/laravelClient.js";

// Bound for a Laravel read that a user action or a room create waits on.
export const LARAVEL_LOOKUP_TIMEOUT_MS = 5_000;

// One bounded getRoomData read. Throws on failure or timeout; never cached here.
export async function fetchRoomFacts(
  roomId: string,
  laravelClient: Pick<LaravelClient, "getRoomData">,
): Promise<{ ownerId: string; kind: RoomKind }> {
  let timeoutId: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error("Authorization timeout")),
      LARAVEL_LOOKUP_TIMEOUT_MS,
    );
  });

  const roomMetadata = await Promise.race([
    laravelClient.getRoomData(roomId),
    timeoutPromise,
  ]).finally(() => {
    if (timeoutId) clearTimeout(timeoutId);
  });

  return { ownerId: String(roomMetadata.owner_id), kind: roomMetadata.kind };
}
