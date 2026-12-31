export function createTrackingOperationLimit({
  maxConcurrent,
  timeoutMs,
} = {}) {
  if (
    !Number.isSafeInteger(maxConcurrent) ||
    maxConcurrent < 1 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1
  ) {
    throw new TypeError("Invalid operation limits.");
  }

  let active = 0;

  async function run(operation) {
    if (typeof operation !== "function") {
      throw new TypeError("Invalid operation.");
    }

    if (active >= maxConcurrent) {
      throw new Error("tracking_operation_busy");
    }

    active++;

    let timer;

    const pending = Promise.resolve()
      .then(operation)
      .finally(() => {
        active--;
      });

    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error("tracking_operation_timeout"));
      }, timeoutMs);
    });

    try {
      return await Promise.race([pending, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  function status() {
    return { active, maxConcurrent, timeoutMs };
  }

  return Object.freeze({ run, status });
}