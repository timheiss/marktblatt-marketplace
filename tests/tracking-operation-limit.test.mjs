import test from "node:test";
import assert from "node:assert/strict";

import {
  createTrackingOperationLimit,
} from "../app/services/tracking-operation-limit.server.js";

function deferred() {
  let resolve;
  let reject;

  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

test("Invalid configuration rejected", () => {
  for (const config of [
    {},
    { maxConcurrent: 0, timeoutMs: 100 },
    { maxConcurrent: 2, timeoutMs: 0 },
    { maxConcurrent: 1.5, timeoutMs: 100 },
  ]) {
    assert.throws(
      () => createTrackingOperationLimit(config),
      TypeError
    );
  }
});

test("Successful operation releases slot", async () => {
  const limit = createTrackingOperationLimit({
    maxConcurrent: 2,
    timeoutMs: 1000,
  });

  assert.equal(await limit.run(() => 123), 123);
  assert.equal(limit.status().active, 0);
});

test("Failed operation releases slot", async () => {
  const limit = createTrackingOperationLimit({
    maxConcurrent: 2,
    timeoutMs: 1000,
  });

  await assert.rejects(
    limit.run(() => {
      throw new Error("simulated_failure");
    }),
    /simulated_failure/
  );

  assert.equal(limit.status().active, 0);
});

test("Maximum two concurrent operations", async () => {
  const limit = createTrackingOperationLimit({
    maxConcurrent: 2,
    timeoutMs: 1000,
  });

  const gate = deferred();

  const first = limit.run(() => gate.promise);
  const second = limit.run(() => gate.promise);

  try {
    assert.equal(limit.status().active, 2);

    await assert.rejects(
      limit.run(() => 123),
      /tracking_operation_busy/
    );
  } finally {
    gate.resolve(true);
    await Promise.all([first, second]);
  }

  assert.equal(limit.status().active, 0);
});

test("Timeout retains slot until operation completes", async () => {
  const limit = createTrackingOperationLimit({
    maxConcurrent: 1,
    timeoutMs: 30,
  });

  const gate = deferred();

  try {
    await assert.rejects(
      limit.run(() => gate.promise),
      /tracking_operation_timeout/
    );

    assert.equal(limit.status().active, 1);

    await assert.rejects(
      limit.run(() => true),
      /tracking_operation_busy/
    );
  } finally {
    gate.resolve(true);
    await new Promise(setImmediate);
  }

  assert.equal(limit.status().active, 0);
  assert.equal(await limit.run(() => true), true);
});

test("Late rejection releases retained slot", async () => {
  const limit = createTrackingOperationLimit({
    maxConcurrent: 1,
    timeoutMs: 30,
  });

  const gate = deferred();

  try {
    await assert.rejects(
      limit.run(() => gate.promise),
      /tracking_operation_timeout/
    );

    assert.equal(limit.status().active, 1);
  } finally {
    gate.reject(new Error("late_failure"));
    await new Promise(setImmediate);
  }

  assert.equal(limit.status().active, 0);
  assert.equal(await limit.run(() => true), true);
});

test("Database operation capacity limited to sixteen", async () => {
  const limit = createTrackingOperationLimit({
    maxConcurrent: 16,
    timeoutMs: 1000,
  });

  const gate = deferred();

  const pending = Array.from(
    { length: 16 },
    () => limit.run(() => gate.promise)
  );

  try {
    assert.equal(limit.status().active, 16);

    await assert.rejects(
      limit.run(() => true),
      /tracking_operation_busy/
    );
  } finally {
    gate.resolve(true);
    await Promise.all(pending);
  }

  assert.equal(limit.status().active, 0);
});