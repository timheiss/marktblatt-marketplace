import assert from "node:assert/strict";

import {
  createStripeBackgroundScheduler,
  STRIPE_BACKGROUND_INTERVALS,
} from "../app/services/stripe-background-scheduler.server.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const STARTUP = 60 * 1000;
const initialTime = Date.parse("2026-12-21T08:00:00Z");

const flags = [
  "STRIPE_BACKGROUND_JOBS_ENABLED",
  "STRIPE_WEBHOOK_ENABLED",
  "STRIPE_CUSTOMER_TAG_WRITES_ENABLED",
];

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;
  console.log(`OK ${passed}: ${name}`);
}

function fixture(options = {}) {
  let clock = initialTime;
  let timerId = 0;

  const timers = new Map();
  const calls = [];
  const logs = [];

  const env = Object.fromEntries(
    flags.map(flag => [flag, "true"])
  );

  const scheduler = createStripeBackgroundScheduler({
    env,

    now: () => clock,

    schedule(callback, delay) {
      const id = ++timerId;

      timers.set(id, {
        callback,
        delay,
        dueAt: clock + delay,
      });

      return id;
    },

    cancel(id) {
      timers.delete(id);
    },

    logger: {
      info(message) {
        logs.push(message);
      },
      warn(message) {
        logs.push(message);
      },
      error(message) {
        logs.push(message);
      },
    },

    async runRetry() {
      calls.push("retry");

      if (options.runRetry) {
        return options.runRetry(env);
      }

      return { success: true };
    },

    async runReconciliation() {
      calls.push("reconciliation");

      if (options.runReconciliation) {
        return options.runReconciliation(env);
      }

      return { success: true };
    },
  });

  return {
    scheduler,
    env,
    timers,
    calls,
    logs,

    advance(ms) {
      clock += ms;
    },

    time() {
      return clock;
    },

    async startup() {
      assert.equal(scheduler.start().success, true);

      clock += STARTUP;

      return scheduler.tick();
    },
  };
}

await test(
  "Verbindliche Zeitintervalle korrekt",
  async () => {
    assert.equal(
      STRIPE_BACKGROUND_INTERVALS.retryMs,
      HOUR
    );

    assert.equal(
      STRIPE_BACKGROUND_INTERVALS.reconciliationMs,
      DAY
    );

    assert.equal(
      STRIPE_BACKGROUND_INTERVALS.startupDelayMs,
      STARTUP
    );
  }
);

await test(
  "Fehlende Hintergrundkonfiguration abgelehnt",
  async () => {
    assert.throws(
      () => createStripeBackgroundScheduler(),
      /INVALID_BACKGROUND_CONFIGURATION/
    );
  }
);

await test(
  "Ungueltige Uhrzeit verhindert Start",
  async () => {
    const scheduler = createStripeBackgroundScheduler({
      env: Object.fromEntries(
        flags.map(flag => [flag, "true"])
      ),
      now: () => NaN,
      runRetry: async () => ({ success: true }),
      runReconciliation: async () => ({ success: true }),
    });

    assert.throws(
      () => scheduler.start(),
      /INVALID_BACKGROUND_TIME/
    );

    assert.equal(
      scheduler.getStatus().started,
      false
    );
  }
);

for (const flag of flags) {
  for (const value of [
    undefined,
    "false",
    "TRUE",
  ]) {
    await test(
      "Fehlende oder ungueltige Freigabe: " +
        flag + " / " + String(value),
      async () => {
        const input = fixture();

        if (value === undefined) {
          delete input.env[flag];
        } else {
          input.env[flag] = value;
        }

        const result = input.scheduler.start();

        assert.equal(result.success, false);
        assert.equal(result.reason, "BACKGROUND_DISABLED");
        assert.equal(input.timers.size, 0);
        assert.equal(input.calls.length, 0);
      }
    );
  }
}

await test(
  "Entfernungsfreigabe fuer Zeitsteuerung nicht erforderlich",
  async () => {
    const input = fixture();

    delete input.env.STRIPE_CUSTOMER_TAG_REMOVAL_ENABLED;

    assert.equal(
      input.scheduler.start().success,
      true
    );

    await input.scheduler.stop();
  }
);

await test(
  "Start fuehrt nicht sofort zu Verarbeitung",
  async () => {
    const input = fixture();

    assert.equal(input.scheduler.start().success, true);
    assert.equal(input.calls.length, 0);
    assert.equal(input.timers.size, 1);

    const timer = [...input.timers.values()][0];

    assert.equal(timer.delay, STARTUP);

    await input.scheduler.stop();
  }
);

await test(
  "Doppelter Start wird blockiert",
  async () => {
    const input = fixture();

    assert.equal(input.scheduler.start().success, true);

    const result = input.scheduler.start();

    assert.equal(result.success, false);
    assert.equal(
      result.reason,
      "BACKGROUND_ALREADY_STARTED"
    );

    assert.equal(input.timers.size, 1);

    await input.scheduler.stop();
  }
);

await test(
  "Vor Ablauf der Startverzoegerung keine Verarbeitung",
  async () => {
    const input = fixture();

    input.scheduler.start();
    input.advance(STARTUP - 1);

    await input.scheduler.tick();

    assert.equal(input.calls.length, 0);

    await input.scheduler.stop();
  }
);

await test(
  "Erster Durchlauf verarbeitet beide Aufgaben",
  async () => {
    const input = fixture();

    const result = await input.startup();

    assert.equal(result.success, true);

    assert.deepEqual(input.calls, [
      "retry",
      "reconciliation",
    ]);

    assert.equal(result.retryRuns, 1);
    assert.equal(result.reconciliationRuns, 1);

    await input.scheduler.stop();
  }
);

await test(
  "Naechste Termine korrekt berechnet",
  async () => {
    const input = fixture();

    await input.startup();

    const status = input.scheduler.getStatus();

    assert.equal(
      status.nextRetryAt,
      input.time() + HOUR
    );

    assert.equal(
      status.nextReconciliationAt,
      input.time() + DAY
    );

    await input.scheduler.stop();
  }
);

await test(
  "Keine Wiederholung vor Ablauf von 60 Minuten",
  async () => {
    const input = fixture();

    await input.startup();

    input.advance(HOUR - 1);

    await input.scheduler.tick();

    assert.equal(input.calls.length, 2);

    await input.scheduler.stop();
  }
);

await test(
  "Wiederholung nach genau 60 Minuten",
  async () => {
    const input = fixture();

    await input.startup();

    input.advance(HOUR);

    await input.scheduler.tick();

    assert.deepEqual(input.calls, [
      "retry",
      "reconciliation",
      "retry",
    ]);

    await input.scheduler.stop();
  }
);

await test(
  "Kein Vertragsabgleich vor Ablauf von 24 Stunden",
  async () => {
    const input = fixture();

    await input.startup();

    input.advance(DAY - 1);

    await input.scheduler.tick();

    assert.equal(
      input.scheduler.getStatus().reconciliationRuns,
      1
    );

    await input.scheduler.stop();
  }
);

await test(
  "Vertragsabgleich nach genau 24 Stunden",
  async () => {
    const input = fixture();

    await input.startup();

    input.advance(DAY);

    await input.scheduler.tick();

    assert.equal(
      input.scheduler.getStatus().reconciliationRuns,
      2
    );

    assert.equal(
      input.scheduler.getStatus().retryRuns,
      2
    );

    await input.scheduler.stop();
  }
);

await test(
  "Verspaeteter Durchlauf erzeugt keine Nachholserie",
  async () => {
    const input = fixture();

    await input.startup();

    input.advance(3 * DAY);

    await input.scheduler.tick();

    assert.equal(
      input.scheduler.getStatus().retryRuns,
      2
    );

    assert.equal(
      input.scheduler.getStatus().reconciliationRuns,
      2
    );

    await input.scheduler.stop();
  }
);

await test(
  "Fehlgeschlagene Wiederholung blockiert Abgleich nicht",
  async () => {
    const input = fixture({
      runRetry: async () => ({
        success: false,
      }),
    });

    const result = await input.startup();

    assert.equal(result.success, false);
    assert.equal(result.failedRuns, 1);

    assert.deepEqual(input.calls, [
      "retry",
      "reconciliation",
    ]);

    await input.scheduler.stop();
  }
);

await test(
  "Ausnahme bei Wiederholung kontrolliert behandelt",
  async () => {
    const input = fixture({
      async runRetry() {
        throw new Error("SIMULATED_RETRY_FAILURE");
      },
    });

    const result = await input.startup();

    assert.equal(result.success, false);
    assert.equal(result.failedRuns, 1);
    assert.equal(result.reconciliationRuns, 1);
    assert.equal(input.timers.size, 1);

    await input.scheduler.stop();
  }
);

await test(
  "Fehlgeschlagener Vertragsabgleich kontrolliert behandelt",
  async () => {
    const input = fixture({
      runReconciliation: async () => ({
        success: false,
      }),
    });

    const result = await input.startup();

    assert.equal(result.success, false);
    assert.equal(result.failedRuns, 1);
    assert.equal(input.timers.size, 1);

    await input.scheduler.stop();
  }
);

await test(
  "Ausnahme beim Vertragsabgleich kontrolliert behandelt",
  async () => {
    const input = fixture({
      async runReconciliation() {
        throw new Error("SIMULATED_SYNC_FAILURE");
      },
    });

    const result = await input.startup();

    assert.equal(result.success, false);
    assert.equal(result.failedRuns, 1);

    await input.scheduler.stop();
  }
);

await test(
  "Zwei fehlgeschlagene Aufgaben getrennt gezaehlt",
  async () => {
    const input = fixture({
      runRetry: async () => ({ success: false }),
      runReconciliation: async () => ({
        success: false,
      }),
    });

    const result = await input.startup();

    assert.equal(result.failedRuns, 2);

    await input.scheduler.stop();
  }
);

await test(
  "Paralleler Durchlauf innerhalb Instanz blockiert",
  async () => {
    let finish;

    const pending = new Promise(resolve => {
      finish = resolve;
    });

    const input = fixture({
      runRetry: () => pending,
    });

    input.scheduler.start();
    input.advance(STARTUP);

    const first = input.scheduler.tick();

    await Promise.resolve();

    const second = await input.scheduler.tick();

    assert.equal(second.success, false);

    assert.equal(
      second.reason,
      "BACKGROUND_NOT_AVAILABLE"
    );

    assert.deepEqual(input.calls, ["retry"]);

    finish({ success: true });

    await first;

    assert.deepEqual(input.calls, [
      "retry",
      "reconciliation",
    ]);

    await input.scheduler.stop();
  }
);

await test(
  "Entzogene Freigabe verhindert weiteren Durchlauf",
  async () => {
    const input = fixture();

    await input.startup();

    delete input.env.STRIPE_BACKGROUND_JOBS_ENABLED;

    input.advance(HOUR);

    const result = await input.scheduler.tick();

    assert.equal(result.success, false);
    assert.equal(result.reason, "BACKGROUND_DISABLED");
    assert.equal(input.calls.length, 2);

    await input.scheduler.stop();
  }
);

await test(
  "Entzogene Freigabe zwischen Aufgaben blockiert Abgleich",
  async () => {
    const input = fixture({
      async runRetry(env) {
        delete env.STRIPE_BACKGROUND_JOBS_ENABLED;

        return { success: true };
      },
    });

    await input.startup();

    assert.deepEqual(input.calls, ["retry"]);

    await input.scheduler.stop();
  }
);

await test(
  "Stop entfernt geplanten Timer",
  async () => {
    const input = fixture();

    input.scheduler.start();

    assert.equal(input.timers.size, 1);

    await input.scheduler.stop();

    assert.equal(input.timers.size, 0);
    assert.equal(
      input.scheduler.getStatus().started,
      false
    );
  }
);

await test(
  "Gestoppter Service verarbeitet keine Aufgaben",
  async () => {
    const input = fixture();

    input.scheduler.start();

    await input.scheduler.stop();

    input.advance(DAY);

    const result = await input.scheduler.tick();

    assert.equal(result.success, false);
    assert.equal(input.calls.length, 0);
  }
);

await test(
  "Stop wartet auf laufende Aufgabe",
  async () => {
    let finish;

    const pending = new Promise(resolve => {
      finish = resolve;
    });

    const input = fixture({
      runRetry: () => pending,
    });

    input.scheduler.start();
    input.advance(STARTUP);

    const running = input.scheduler.tick();

    await Promise.resolve();

    let stopped = false;

    const stopping = input.scheduler.stop().then(() => {
      stopped = true;
    });

    await Promise.resolve();

    assert.equal(stopped, false);

    finish({ success: true });

    await running;
    await stopping;

    assert.equal(stopped, true);
    assert.equal(input.timers.size, 0);
    assert.deepEqual(input.calls, ["retry"]);
  }
);

await test(
  "Erneuter Start nach Stop moeglich",
  async () => {
    const input = fixture();

    input.scheduler.start();

    await input.scheduler.stop();

    assert.equal(
      input.scheduler.start().success,
      true
    );

    assert.equal(input.timers.size, 1);

    await input.scheduler.stop();
  }
);

await test(
  "Tatsaechlicher Timer-Callback startet Verarbeitung",
  async () => {
    const input = fixture();

    input.scheduler.start();
    input.advance(STARTUP);

    const [id, timer] = [...input.timers.entries()][0];

    input.timers.delete(id);

    timer.callback();

    for (let i = 0; i < 30; i++) {
      await Promise.resolve();
    }

    assert.deepEqual(input.calls, [
      "retry",
      "reconciliation",
    ]);

    assert.equal(
      input.scheduler.getStatus().running,
      false
    );

    assert.equal(input.timers.size, 1);

    await input.scheduler.stop();
  }
);

await test(
  "Intervalle werden ab Abschluss berechnet",
  async () => {
    let input;

    input = fixture({
      async runRetry() {
        input.advance(120000);

        return { success: true };
      },
    });

    await input.startup();

    assert.equal(
      input.scheduler.getStatus().nextRetryAt,
      initialTime + STARTUP + 120000 + HOUR
    );

    await input.scheduler.stop();
  }
);

console.log("");
console.log(
  `Alle ${passed} Zeitsteuerungspruefungen bestanden.`
);
