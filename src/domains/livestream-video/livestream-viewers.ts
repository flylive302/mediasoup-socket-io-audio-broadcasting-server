import type { User } from "@src/auth/types.js";
import { publicUser, type PublicUser } from "@src/shared/public-user.js";

export const VIEWERS_PAGE_SIZE = 30;

export interface ViewersPage {
  viewers: PublicUser[];
  nextCursor: string | null;
}

// One row per user, the Host left out, ascending id.
export function viewerRows(
  sockets: ReadonlyArray<{ data: unknown }>,
  hostUserId: number,
): PublicUser[] {
  const rows = new Map<number, PublicUser>();
  for (const { data } of sockets) {
    // A socket read from another instance can arrive without its user.
    const user = (data as { user?: User } | undefined)?.user;
    if (!user || user.id === hostUserId || rows.has(user.id)) continue;
    rows.set(user.id, publicUser(user));
  }
  return [...rows.values()].sort((a, b) => a.id - b.id);
}

// The cursor is a user id, not an offset, so a Viewer who leaves or joins between
// two pages cannot shift another one across the page edge.
export function viewersPage(rows: PublicUser[], cursor: string | undefined): ViewersPage {
  const after = cursor === undefined ? 0 : Number(cursor);
  const rest = rows.filter((row) => row.id > after);
  const viewers = rest.slice(0, VIEWERS_PAGE_SIZE);
  const last = viewers.at(-1);
  return {
    viewers,
    nextCursor: last && rest.length > viewers.length ? String(last.id) : null,
  };
}
