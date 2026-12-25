import { describe, expect, it } from "vitest";
import { Turn } from "../../src/session/turn.js";
import type { PendingTurnCheckpoint } from "../../src/types.js";

const checkpoint: PendingTurnCheckpoint = {
  kind: "session",
  reason: "before_snapshot_failed",
  parentLeafId: "leaf",
};

function capturing(): Turn {
  const turn = new Turn("leaf");
  turn.startCapture(Promise.resolve());
  return turn;
}

describe("turn phases", () => {
  it("lets exactly one agent_end claim a turn and one finalize take its checkpoint", () => {
    const turn = capturing();
    turn.settle(checkpoint);
    expect([turn.claim(), turn.claim()]).toEqual([true, false]);
    expect(turn.take()).toBe(checkpoint);
    expect(() => turn.take()).toThrow("Turn.take() while closed");
    expect(turn.claim()).toBe(false);
  });

  it("hands a snapshot that settles after agent_end to the finalize, not to the next turn", () => {
    const turn = capturing();
    expect(turn.claim()).toBe(true);
    expect(turn.settle(checkpoint)).toBe(true);
    // The next prompt drops the turn while its finalize is still deferred.
    expect(turn.abandon()).toBeUndefined();
    expect(turn.take()).toBe(checkpoint);
  });

  it("returns an abandoned turn's checkpoint once and refuses a later one", () => {
    const ready = capturing();
    ready.settle(checkpoint);
    expect(ready.abandon()).toBe(checkpoint);
    expect(ready.abandon()).toBeUndefined();
    const inFlight = capturing();
    expect(inFlight.abandon()).toBeUndefined();
    expect(inFlight.settle(checkpoint)).toBe(false);
  });

  it("gives a turn that ended before its capture started a boundary without files", () => {
    const turn = new Turn("leaf");
    expect(turn.claim()).toBe(true);
    expect(() => turn.startCapture(Promise.resolve())).toThrow("while finalizing");
    expect(turn.take()).toEqual(checkpoint);
  });

  it("cannot be captured or settled twice", () => {
    const turn = capturing();
    expect(() => turn.startCapture(Promise.resolve())).toThrow("while capturing");
    turn.settle(checkpoint);
    expect(() => turn.settle(checkpoint)).toThrow("while ready");
    turn.claim();
    expect(() => turn.settle(checkpoint)).toThrow("while finalizing");
  });
});
