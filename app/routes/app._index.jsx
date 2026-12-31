import { useState } from "react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate, unauthenticated } from "../shopify.server";
import { useFetcher } from "react-router";
import {
  readTrackingDiagnostics,
} from "../services/tracking-diagnostics.server.js";
import {
  createTrackingOperationLimit,
} from "../services/tracking-operation-limit.server.js";

const diagnosticsLimit = createTrackingOperationLimit({
  maxConcurrent: 1,
  timeoutMs: 12000,
});

export const loader = async ({ request }) => {
  await authenticate.admin(request);
  return null;
};

export async function action({ request }) {
  const { session } = await authenticate.admin(request);

  if (session?.shop !== "0yr6cb-b4.myshopify.com") {
    throw new Response("Zugriff verweigert.", {
      status: 403,
    });
  }

  const form = await request.formData();

  if (form.get("intent") !== "tracking-diagnostics") {
    return Response.json(
      { success: false, error: "Ungueltige Anfrage." },
      { status: 400 }
    );
  }

  try {
    const result = await diagnosticsLimit.run(async () => {
      const { admin } = await unauthenticated.admin(
        session.shop
      );

      return readTrackingDiagnostics({
        admin,
        shop: session.shop,
      });
    });

    return Response.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return Response.json(
      {
        success: false,
        error: "Tracking-Konfiguration konnte nicht geprueft werden.",
      },
      {
        status: 503,
        headers: { "Cache-Control": "no-store" },
      }
    );
  }
}

export default function Index() {
  const diagnostics = useFetcher();
  const tracking = diagnostics.data;
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const testPackageApi = async () => {
    setLoading(true);
    setError(null);
    setResult(null);

    try {
      const response = await fetch("/api/package");

      const data = await response.json();

      if (!response.ok) {
        throw new Error(
          data?.error || "Die Paket-API konnte nicht geladen werden."
        );
      }

      setResult(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <s-page heading="Marktblatt Marketplace">
      <s-section heading="Paket-System testen">
        <s-stack direction="block" gap="base">

          <s-paragraph>
            Hier prüfen wir, welche Marktblatt-Pakete in Shopify gefunden werden.
          </s-paragraph>

          <s-button
            variant="primary"
            onClick={testPackageApi}
            {...(loading ? { loading: true } : {})}
          >
            Paket-API testen
          </s-button>

          {error && (
            <s-box
              padding="base"
              borderWidth="base"
              borderRadius="base"
            >
              <s-text>
                Fehler: {error}
              </s-text>
            </s-box>
          )}

          {result && (
            <s-section heading="API-Ergebnis">
              <s-stack direction="block" gap="base">

                <s-text>
                  Gefundene Pakete: {result.subscriptionsFound ?? 0}
                </s-text>

                <s-box
                  padding="base"
                  borderWidth="base"
                  borderRadius="base"
                  background="subdued"
                >
                  <pre
                    style={{
                      margin: 0,
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                    }}
                  >
                    {JSON.stringify(result, null, 2)}
                  </pre>
                </s-box>

              </s-stack>
            </s-section>
          )}

        </s-stack>
      </s-section>
      <s-section heading="Tracking-Konfiguration">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            API-Berechtigungen und Vertriebskanaele pruefen.
          </s-paragraph>

          <s-button
            variant="primary"
            disabled={diagnostics.state !== "idle"}
            onClick={() =>
              diagnostics.submit(
                { intent: "tracking-diagnostics" },
                { method: "post", action: "/app?index" }
              )
            }
          >
            Tracking-Konfiguration pruefen
          </s-button>

          {tracking?.success === false && (
            <s-paragraph>{tracking.error}</s-paragraph>
          )}

          {tracking?.success === true && (
            <s-stack direction="block" gap="base">
              <s-text>
                Konfiguration: {
                  tracking.ready ? "Korrekt" : "Pruefung erforderlich"
                }
              </s-text>

              <s-text>Shop: {tracking.shop}</s-text>

              <s-text>
                Shop-Konfiguration: {
                  tracking.shopCorrect ? "Korrekt" : "Fehlerhaft"
                }
              </s-text>

              <s-text>
                write_app_proxy: {
                  tracking.proxyScope ? "Erteilt" : "Fehlt"
                }
              </s-text>

              <s-text>
                read_publications: {
                  tracking.publicationScope ? "Erteilt" : "Fehlt"
                }
              </s-text>

              <s-text>
                Onlineshop-Publication: {
                  tracking.publicationCorrect ? "Korrekt" : "Pruefen"
                }
              </s-text>

              <s-text>
                Publication-ID: {tracking.publicationId ?? "Fehlt"}
              </s-text>

              <s-text>
                Tracking konfiguriert: {
                  tracking.trackingEnabled ? "Aktiv" : "Deaktiviert"
                }
              </s-text>

              <s-text>
                Cleanup konfiguriert: {
                  tracking.cleanupEnabled ? "Aktiv" : "Deaktiviert"
                }
              </s-text>

              <s-section heading="Vertriebskanaele">
                {tracking.publications.map((publication) => (
                  <s-paragraph key={publication.id}>
                    {publication.name}: {publication.id}
                  </s-paragraph>
                ))}
              </s-section>
            </s-stack>
          )}
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};