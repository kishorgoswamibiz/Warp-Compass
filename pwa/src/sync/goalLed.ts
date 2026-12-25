/**
 * "One session only" for the goal-based interviewer (phase 19, section 7b).
 *
 * The phone always pulls the newest brief, so without this a third session on the same brief would
 * be goal-led too. Remembered on the phone, and only once a session has actually been delivered.
 */

import { defaultStorage } from "./participant";
import type { StorageLike } from "./participant";

const KEY = "wc.goal_led_done";

export function goalLedDone(briefId: string, storage: StorageLike = defaultStorage()): boolean {
  return storage.getItem(KEY) === briefId;
}

export function markGoalLedDone(briefId: string, storage: StorageLike = defaultStorage()): void {
  storage.setItem(KEY, briefId);
}
