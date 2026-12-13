import type { Env } from "./providers";

const PHYSICAL_DICE_USER_IDS = new Set([
  "3a20ea83-7ca2-4897-b299-c8e451eec610",
]);

export function canUsePhysicalDiceCamera(userId: string, env: Env): boolean {
  if (env.PHYSICAL_DICE_USER_IDS === undefined) {
    return PHYSICAL_DICE_USER_IDS.has(userId.toLowerCase());
  }

  return env.PHYSICAL_DICE_USER_IDS
    .split(",")
    .map((id) => id.trim().toLowerCase())
    .includes(userId.toLowerCase());
}
