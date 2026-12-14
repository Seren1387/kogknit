import assert from "node:assert/strict";
import test from "node:test";

import { buildCodexTransferPackage, ContextBudgetError } from "./buildCodexTransferPackage.js";

const exchange = (index, incomplete = false) => ({
  index, id: `turn-${index}`, startedAt: "2026-01-01T00:00:00.000Z", latestActivityAt: "2026-01-01T00:01:00.000Z",
  incomplete, userRequest: { text: `Request ${index}` }, finalResponses: incomplete ? [] : [{ text: `Final ${index}` }],
  fileChangeIds: [`change-${index}`], toolActivityIds: [`read-${index}`],
});

const session = {
  title: "Source", externalThreadId: "source-id", conversation: { exchanges: [exchange(1), exchange(2, true), exchange(3)] },
  fileChanges: [{ id: "change-1", path: "a.js", status: "completed", evidence: "file_change_event", diff: "@@ diff @@" }],
  toolActivities: [{ id: "read-1", name: "read_file", status: "completed", structuredPaths: ["a.js"] }],
};

test("builds ordered archives and excludes incomplete latest exchanges", () => {
  const result = buildCodexTransferPackage({ sources: [{ session, selection: { mode: "latest-complete", count: 2 } }] });
  assert.match(result.text, /EXCHANGE 1/);
  assert.match(result.text, /EXCHANGE 3/);
  assert.doesNotMatch(result.text, /EXCHANGE 2/);
  assert.match(result.text, /Recorded diff/);
  assert.equal(result.summary.userRequests, 2);
});

test("never silently exceeds the requested context budget", () => {
  assert.throws(() => buildCodexTransferPackage({ sources: [{ session, selection: { mode: "all" } }], tokenBudget: 1 }), ContextBudgetError);
});
