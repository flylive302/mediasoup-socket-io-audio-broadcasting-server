import type { User } from "@src/auth/types.js";

export const VIEWERS_PAGE_SIZE = 30;

export interface ViewerRow {
  userId: number;
  name: string;
  avatar: string | null;
}

export interface ViewersPage {
  viewers: ViewerRow[];
  nextCursor: string | null;
}

// One row per user, the Host left out, ascending userId.
export function viewerRows(
  sockets: ReadonlyArray<{ data: unknown }>,
  hostUserId: number,
): ViewerRow[] {
  const rows = new Map<number, ViewerRow>();
  for (const { data } of sockets) {
    // A socket read from another instance can arrive without its user.
    const user = (data as { user?: Pick<User, "id" | "name" | "avatar"> } | undefined)?.user;
    if (!user || user.id === hostUserId || rows.has(user.id)) continue;
    // Pick, never spread: user also holds email, phone and coins.
    rows.set(user.id, { userId: user.id, name: user.name, avatar: user.avatar || null });
  }
  return [...rows.values()].sort((a, b) => a.userId - b.userId);
}

// The cursor is a userId, not an offset, so a Viewer who leaves or joins between
// two pages cannot shift another one across the page edge.
export function viewersPage(rows: ViewerRow[], cursor: string | undefined): ViewersPage {
  const after = cursor === undefined ? 0 : Number(cursor);
  const rest = rows.filter((row) => row.userId > after);
  const viewers = rest.slice(0, VIEWERS_PAGE_SIZE);
  const last = viewers.at(-1);
  return {
    viewers,
    nextCursor: last && rest.length > viewers.length ? String(last.userId) : null,
  };
}
