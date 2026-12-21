import {
  useLoaderData,
  useFetcher,
} from "react-router";

import {
  boundary,
} from "@shopify/shopify-app-react-router/server";

import {
  authenticate,
} from "../shopify.server";

import db from "../db.server";

import {
  buildStripeSubscriptionOverview,
} from "../services/stripe-subscription.server.js";

import {
  runStripeDailySync,
} from "../services/stripe-daily-sync.server.js";

const SHOP = "0yr6cb-b4.myshopify.com";

async function authenticateSubscriptionAdmin(request) {
  const context = await authenticate.admin(request);

  if (context.session?.shop !== SHOP) {
    throw new Response("Zugriff nicht erlaubt.", {
      status: 403,
    });
  }

  return context;
}

function writesEnabled() {
  return (
    process.env.STRIPE_DAILY_SYNC_ENABLED === "true" &&
    process.env.STRIPE_CUSTOMER_TAG_WRITES_ENABLED === "true" &&
    process.env.STRIPE_WEBHOOK_ENABLED !== "true"
  );
}

export const loader = async ({ request }) => {
  await authenticateSubscriptionAdmin(request);

  try {
    const overview =
      await buildStripeSubscriptionOverview();

    const packages = {
      Starter: 0,
      Business: 0,
      Professional: 0,
      Enterprise: 0,
    };

    let activeCustomers = 0;
    let activeSubscriptions = 0;
    let endedSubscriptions = 0;
    let uncertainSubscriptions = 0;

    for (const customer of overview.customers) {
      let active = false;

      for (const subscription of customer.subscriptions) {
        if (subscription.status === "valid") {
          active = true;
          activeSubscriptions++;

          if (
            Object.hasOwn(
              packages,
              subscription.package
            )
          ) {
            packages[subscription.package]++;
          }
        } else if (subscription.status === "ended") {
          endedSubscriptions++;
        } else {
          uncertainSubscriptions++;
        }
      }

      if (active) {
        activeCustomers++;
      }
    }

    return {
      success: true,
      complete: overview.complete === true,
      totalSubscriptions: overview.totalSubscriptions,
      customerCount: overview.customers.length,
      activeCustomers,
      activeSubscriptions,
      endedSubscriptions,
      uncertainSubscriptions,
      unresolvedSubscriptions:
        overview.unresolvedSubscriptions,
      packages,
      writesEnabled: writesEnabled(),
      removalEnabled:
        writesEnabled() &&
        process.env.STRIPE_CUSTOMER_TAG_REMOVAL_ENABLED === "true",
    };

  } catch {
    return {
      success: false,
      message:
        "Die Abonnementdaten konnten nicht geladen werden.",
    };
  }
};

export const action = async ({ request }) => {
  const { admin } =
    await authenticateSubscriptionAdmin(request);

  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
    });
  }

  const formData = await request.formData();

  if (formData.get("intent") !== "sync") {
    return {
      success: false,
      message: "Ungültige Aktion.",
    };
  }

  const dryRun = !writesEnabled();

  try {
    const result = await runStripeDailySync({
      db,
      dryRun,

      async loadAdmin(shop) {
        if (shop !== SHOP) {
          throw new Error("INVALID_MARKTBLATT_SHOP");
        }

        return admin;
      },
    });

    return {
      ...result,
      message: result.success
        ? dryRun
          ? "Die Vertragsprüfung wurde erfolgreich abgeschlossen."
          : "Die Kunden-Tags wurden erfolgreich abgeglichen."
        : "Der Vertragsabgleich konnte nicht vollständig abgeschlossen werden.",
    };

  } catch {
    return {
      success: false,
      message:
        "Der Vertragsabgleich konnte nicht ausgeführt werden.",
    };
  }
};

export default function Subscriptions() {
  const data = useLoaderData();
  const fetcher = useFetcher();

  const busy = fetcher.state !== "idle";
  const result = fetcher.data;

  function synchronize() {
    if (busy) return;

    const formData = new FormData();

    formData.set("intent", "sync");

    fetcher.submit(formData, {
      method: "post",
    });
  }

  return (
    <s-page heading="Anbieterabonnements">

      {!data.success ? (
        <s-banner tone="critical">
          {data.message}
        </s-banner>
      ) : (
        <>
          {!data.complete && (
            <s-banner tone="warning">
              Die Vertragsdaten sind nicht vollständig.
              Angezeigte Zahlen können unvollständig sein.
            </s-banner>
          )}

          <s-section heading="Abonnementübersicht">
            <s-stack direction="block" gap="base">

              <s-text>
                Abonnements insgesamt: {data.totalSubscriptions}
              </s-text>

              <s-text>
                Zugeordnete Anbieter: {data.customerCount}
              </s-text>

              <s-text>
                Aktive Anbieter: {data.activeCustomers}
              </s-text>

              <s-text>
                Aktive Abonnements: {data.activeSubscriptions}
              </s-text>

              <s-text>
                Beendete Abonnements: {data.endedSubscriptions}
              </s-text>

              <s-text>
                Unklarer Vertragsstatus: {data.uncertainSubscriptions}
              </s-text>

              <s-text>
                Ungeklärte Zuordnungen: {data.unresolvedSubscriptions}
              </s-text>

            </s-stack>
          </s-section>

          <s-section heading="Aktive Anbieterpakete">
            <s-stack direction="block" gap="base">

              {Object.entries(data.packages).map(
                ([name, count]) => (
                  <s-text key={name}>
                    {name}: {count}
                  </s-text>
                )
              )}

            </s-stack>
          </s-section>

          <s-section heading="Kunden-Tag-Abgleich">
            <s-stack direction="block" gap="base">

              <s-paragraph>
                Gleichen Sie die Anbieterabonnements mit
                dem Kunden-Tag „Business Kunde“ ab.
              </s-paragraph>

              <s-text>
                Vorgesehenes automatisches Prüfintervall:
                24 Stunden
              </s-text>

              <s-banner tone={
                data.writesEnabled ? "success" : "warning"
              }>
                {data.writesEnabled
                  ? "Tag-Aktualisierung freigegeben."
                  : "Prüfmodus aktiv. Kunden-Tags werden nicht verändert."}
              </s-banner>

              {!data.removalEnabled && (
                <s-text>
                  Automatische Tag-Entfernung ist gesperrt.
                </s-text>
              )}

              <s-button
                variant="primary"
                disabled={busy || !data.complete}
                onClick={synchronize}
              >
                {busy
                  ? "Vertragsabgleich läuft..."
                  : data.writesEnabled
                    ? "Jetzt aktualisieren"
                    : "Jetzt prüfen"}
              </s-button>

              {result && !busy && (
                <>
                  <s-banner tone={
                    result.success ? "success" : "warning"
                  }>
                    {result.message}
                  </s-banner>

                  {typeof result.customerCount === "number" && (
                    <s-stack direction="block" gap="small">

                      <s-text>
                        Geprüfte Anbieter: {result.customerCount}
                      </s-text>

                      <s-text>
                        Tags hinzugefügt: {result.added}
                      </s-text>

                      <s-text>
                        Tags entfernt: {result.removed}
                      </s-text>

                      <s-text>
                        Unverändert: {result.unchanged}
                      </s-text>

                      <s-text>
                        Vorgesehene Vergaben: {result.wouldAdd}
                      </s-text>

                      <s-text>
                        Vorgesehene Entfernungen: {result.wouldRemove}
                      </s-text>

                      <s-text>
                        Übersprungen: {result.skipped}
                      </s-text>

                      <s-text>
                        Fehler: {result.failed}
                      </s-text>

                    </s-stack>
                  )}

                  {result.completedAt && (
                    <s-text>
                      Dieser Durchlauf beendet am{" "}
                      {new Date(
                        result.completedAt
                      ).toLocaleString("de-DE", {
                        timeZone: "Europe/Berlin",
                      })}
                    </s-text>
                  )}
                </>
              )}

            </s-stack>
          </s-section>
        </>
      )}

    </s-page>
  );
}

export const headers = args =>
  boundary.headers(args);
