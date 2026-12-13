import { describe, expect, it } from "vitest";
import { onRequestPost } from "../functions/api/actions";
import { onRequestGet as getMe } from "../functions/api/me";
import { onRequestPost as submitScore } from "../functions/api/scores";
import { addUser, call, createTestDb, request, testEnv } from "./d1";

describe("action log API", () => {
  it("stores the physical dice input mode with the action batch", async () => {
    const db = createTestDb();
    const user = await addUser(db, "CameraTester");
    const gameId = crypto.randomUUID();
    const env = testEnv(db, { PHYSICAL_DICE_USER_IDS: user.id });
    const profile = await call(getMe, env, request(user, "GET", "/api/me"));
    expect(profile.body).toMatchObject({ physicalDiceCamera: true });
    const result = await call(
      onRequestPost,
      env,
      request(user, "POST", "/api/actions", {
      gameId,
      mode: "Single",
      diceInputMode: "Physical",
      actions: [{
        seq: 1,
        type: "Roll",
        at: Date.now() - 100,
        turn: 1,
        roll: 1,
        dice: "13526",
      }],
      }),
    );

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ accepted: 1 });
    const row = await db.prepare(
      "SELECT mode, dice_input_mode, dice FROM game_actions WHERE client_game_id = ?1",
    ).bind(gameId).first<{ mode: string; dice_input_mode: string; dice: string }>();
    expect(row).toEqual({ mode: "Single", dice_input_mode: "Physical", dice: "13526" });
  });

  it("does not enable or accept physical dice for another account", async () => {
    const db = createTestDb();
    const user = await addUser(db, "RegularPlayer");
    const env = testEnv(db, { PHYSICAL_DICE_USER_IDS: crypto.randomUUID() });
    const profile = await call(getMe, env, request(user, "GET", "/api/me"));
    expect(profile.body).toMatchObject({ physicalDiceCamera: false });

    const result = await call(onRequestPost, env, request(user, "POST", "/api/actions", {
      gameId: crypto.randomUUID(),
      mode: "Single",
      diceInputMode: "Physical",
      actions: [{
        seq: 1,
        type: "Roll",
        at: Date.now() - 100,
        turn: 1,
        roll: 1,
        dice: "12345",
      }],
    }));
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: "feature_unavailable" });

    const score = await call(submitScore, env, request(user, "POST", "/api/scores", {
      gameId: crypto.randomUUID(),
      mode: "Single",
      diceInputMode: "Physical",
      total: 250,
    }));
    expect(score.status).toBe(403);
    expect(score.body).toEqual({ error: "feature_unavailable" });
  });
});
