// How good this browser is at Snake Game, for online matches: a percentile,
// 0 (lowest) to 1 (best), of its best leaderboard score among every name's
// best, or null when it has no ranked game. Worked out in the database from
// runs tied to this client key (uwusnek_match_skill, migrations/005), never
// from anything the browser sends.

import { rpc } from "./supabase.js";

export async function skillFor(clientKey) {
  try {
    const value = await rpc("uwusnek_match_skill", { p_client_key: clientKey });
    const n = typeof value === "number" ? value : Number(value);
    return value === null || value === undefined || !Number.isFinite(n) ? null : Math.min(1, Math.max(0, n));
  } catch {
    // Not applied yet, or the database is busy: unrated.
    return null;
  }
}
