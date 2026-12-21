import { useState } from "react";
import { useLoaderData, useFetcher } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

async function authenticateAnnouncementAdmin(request) {
  const { session } = await authenticate.admin(request);

  if (session?.shop !== ALLOWED_SHOP) {
    throw new Response("Zugriff nicht erlaubt.", {
      status: 403,
    });
  }

  return session.shop;
}

export const loader = async ({ request }) => {
  const shop = await authenticateAnnouncementAdmin(request);

  const announcement =
    await db.marketplaceAnnouncement.findUnique({
      where: { shop },
      select: {
        enabled: true,
        heading: true,
        message: true,
        updatedAt: true,
      },
    });

  return Response.json({
    announcement: announcement ?? {
      enabled: false,
      heading: "Aktuelle Informationen",
      message: "",
      updatedAt: null,
    },
  }, {
    headers: {
      "Cache-Control": "no-store",
    },
  });
};

export const action = async ({ request }) => {
  const shop = await authenticateAnnouncementAdmin(request);

  if (request.method !== "POST") {
    return Response.json({
      success: false,
      message: "Methode nicht erlaubt.",
    }, { status: 405 });
  }

  const formData = await request.formData();

  const rawEnabled = formData.get("enabled");
  const rawHeading = formData.get("heading");
  const rawMessage = formData.get("message");

  if (
    !["true", "false"].includes(rawEnabled) ||
    typeof rawHeading !== "string" ||
    typeof rawMessage !== "string"
  ) {
    return {
      success: false,
      message: "Ungültige Eingaben.",
    };
  }

  const enabled = rawEnabled === "true";

  const heading =
    rawHeading.trim() || "Aktuelle Informationen";

  const message = rawMessage.trim();

  if (heading.length > 100) {
    return {
      success: false,
      message: "Die Überschrift darf maximal 100 Zeichen enthalten.",
    };
  }

  if (message.length > 2000) {
    return {
      success: false,
      message: "Die Mitteilung darf maximal 2000 Zeichen enthalten.",
    };
  }

  if (enabled && !message) {
    return {
      success: false,
      message: "Bitte geben Sie eine Mitteilung ein.",
    };
  }

  try {
    const saved =
      await db.marketplaceAnnouncement.upsert({
        where: { shop },

        create: {
          shop,
          enabled,
          heading,
          message,
        },

        update: {
          enabled,
          heading,
          message,
        },

        select: {
          enabled: true,
          heading: true,
          message: true,
          updatedAt: true,
        },
      });

    return {
      success: true,
      message: enabled
        ? "Die Mitteilung wurde gespeichert und veröffentlicht."
        : "Die Mitteilung wurde gespeichert und ausgeblendet.",
      announcement: saved,
    };

  } catch (error) {
    console.error("ANNOUNCEMENT SAVE ERROR:", error);

    return {
      success: false,
      message: "Die Mitteilung konnte nicht gespeichert werden.",
    };
  }
};

export default function Announcements() {
  const { announcement } = useLoaderData();
  const fetcher = useFetcher();

  const [enabled, setEnabled] =
    useState(announcement.enabled);

  const [heading, setHeading] =
    useState(announcement.heading);

  const [message, setMessage] =
    useState(announcement.message);

  const saving = fetcher.state !== "idle";

  const savedAnnouncement =
    fetcher.data?.success === true
      ? fetcher.data.announcement
      : announcement;

  const saveAnnouncement = () => {
    if (saving) return;

    const formData = new FormData();

    formData.set("enabled", String(enabled));
    formData.set("heading", heading);
    formData.set("message", message);

    fetcher.submit(formData, {
      method: "post",
    });
  };

  return (
    <s-page heading="Mitteilungen">

      <s-section heading="Zentrale Anbietermitteilung">

        <s-stack direction="block" gap="base">

          <s-paragraph>
            Informieren Sie alle Marktblatt-Anbieter
            über aktuelle Störungen, Fehlerbehebungen,
            Wartungsarbeiten und Neuigkeiten.
          </s-paragraph>

          <s-banner
            tone={savedAnnouncement.enabled
              ? "success"
              : "warning"}
          >
            {savedAnnouncement.enabled
              ? "Die gespeicherte Mitteilung ist aktiv."
              : "Das Informationsfeld ist ausgeblendet."}
          </s-banner>

          <s-checkbox
            label="Informationsfeld anzeigen"
            checked={enabled}
            disabled={saving}
            onChange={(event) =>
              setEnabled(event.currentTarget.checked)
            }
          />

          <s-text-field
            label="Überschrift"
            value={heading}
            disabled={saving}
            onInput={(event) =>
              setHeading(event.currentTarget.value)
            }
          />

          <s-text>
            {heading.length} von 100 Zeichen
          </s-text>

          <s-text-area
            label="Mitteilung"
            value={message}
            disabled={saving}
            onInput={(event) =>
              setMessage(event.currentTarget.value)
            }
          />

          <s-text>
            {message.length} von 2000 Zeichen
          </s-text>

          <s-button
            variant="primary"
            disabled={
              saving ||
              heading.length > 100 ||
              message.length > 2000 ||
              (enabled && !message.trim())
            }
            onClick={saveAnnouncement}
          >
            {saving
              ? "Mitteilung wird gespeichert..."
              : "Mitteilung speichern"}
          </s-button>

          {fetcher.data?.message && !saving && (
            <s-banner
              tone={fetcher.data.success
                ? "success"
                : "critical"}
            >
              {fetcher.data.message}
            </s-banner>
          )}

          {savedAnnouncement.updatedAt && (
            <s-text>
              Zuletzt gespeichert am{" "}
              {new Date(
                savedAnnouncement.updatedAt
              ).toLocaleString("de-DE", {
                timeZone: "Europe/Berlin",
              })}
            </s-text>
          )}

        </s-stack>

      </s-section>

      <s-section heading="Vorschau">

        {enabled && message.trim() ? (
          <s-banner
            tone="warning"
            heading={
              heading.trim() || "Aktuelle Informationen"
            }
          >
            <s-stack direction="block" gap="small">

              {message.split(/\r?\n/).map((line, index) => (
                <s-text key={index}>
                  {line || " "}
                </s-text>
              ))}

            </s-stack>
          </s-banner>
        ) : (
          <s-paragraph>
            Das Informationsfeld wird ausgeblendet.
          </s-paragraph>
        )}

        <s-paragraph>
          Änderungen werden erst nach dem Speichern
          für die Anbieter übernommen.
        </s-paragraph>

      </s-section>

    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
