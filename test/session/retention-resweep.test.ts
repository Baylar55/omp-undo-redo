import { access, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type * as Services from "../../src/session/services.js";
import { activeHeartbeatPath } from "../../src/history/liveness.js";
import { historyPath, tombstonePath } from "../../src/history/layout.js";
import ompUndoRedo from "../../src/index.js";
import { checkpointNamespace } from "../../src/infra/paths.js";
import { resweepRetention, retentionResweepIntervalMs } from "../../src/session/housekeeping.js";
import {
  context,
  FakeExtensionApi,
  gitRepository,
  makeRepository,
  rmRetry,
  type TestEntry,
} from "../helpers/index.js";

const created = vi.hoisted(() => [] as Services.ExtensionServices[]);
vi.mock("../../src/session/services.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Services>();
  return {
    ...actual,
    createServices: (deps: Parameters<typeof actual.createServices>[0]) => {
      const services = actual.createServices(deps);
      created.push(services);
      return services;
    },
  };
});

describe("periodic retention re-sweep", () => {
  it("scales the interval to short retentions, within 10 min and 12 h", () => {
    const min = 10 * 60 * 1000;
    const hour = 60 * 60 * 1000;
    expect(retentionResweepIntervalMs(0, min)).toBe(12 * hour);
    expect(retentionResweepIntervalMs(2, min)).toBe(12 * hour);
    expect(retentionResweepIntervalMs(30, min)).toBe(12 * hour);
    expect(retentionResweepIntervalMs(0.5, min)).toBe(3 * hour);
    expect(retentionResweepIntervalMs(0.001, min)).toBe(min);
  });

  it("expires a history that went dormant after the process's first sweep", async () => {
    const cwd = await makeRepository();
    const prompt: TestEntry = {
      id: "prompt",
      parentId: null,
      type: "message",
      message: { role: "user" },
    };
    const response: TestEntry = {
      id: "response",
      parentId: prompt.id,
      type: "message",
      message: { role: "assistant" },
    };
    try {
      created.length = 0;
      // Long-lived process: its boot sweep and per-store expiry are done and cached.
      const longLivedApi = new FakeExtensionApi();
      ompUndoRedo(longLivedApi as never);
      const longLived = created[0]!;
      const liveCtx = context(cwd, "resweep-live");
      await longLivedApi.emit("session_start", liveCtx);
      await longLived.privateRetentionSweep;
      expect(longLived.expirationPromises.size).toBeGreaterThan(0);

      // Another process leaves a session that then ages past retention.
      const otherApi = new FakeExtensionApi();
      ompUndoRedo(otherApi as never);
      const otherCtx = context(cwd, "resweep-dormant");
      otherCtx.leaf = prompt.id;
      otherCtx.branch = [prompt];
      otherCtx.entries = [prompt];
      await otherApi.emit("session_start", otherCtx);
      await otherApi.emit("before_agent_start", otherCtx);
      await writeFile(join(cwd, "tracked.txt"), "changed\n");
      otherCtx.leaf = response.id;
      otherCtx.branch = [prompt, response];
      otherCtx.entries = [prompt, response];
      await otherApi.emit("agent_end", otherCtx);
      await otherApi.emit("session_shutdown", otherCtx);

      const repo = await gitRepository(cwd);
      const hPath = historyPath(repo, "resweep-dormant");
      const content = JSON.parse(await readFile(hPath, "utf8"));
      content.lastAccessedAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
      await writeFile(hPath, JSON.stringify(content));
      await rm(
        activeHeartbeatPath(
          join(repo.storeDir, "omp-undo-redo", "history"),
          checkpointNamespace("resweep-dormant"),
        ),
        { force: true },
      );
      const tombstone = tombstonePath(repo, "resweep-dormant");
      await expect(access(tombstone)).rejects.toThrow();

      await resweepRetention(longLived);
      // Bun resolves access() with null, Node with undefined: just require it not to reject.
      await access(tombstone);

      await longLivedApi.emit("session_shutdown", liveCtx);
    } finally {
      await rmRetry(cwd);
    }
  }, 30_000);
});
