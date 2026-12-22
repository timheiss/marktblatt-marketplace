import db from "../db.server";
import { authenticate } from "../shopify.server";

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Cache-Control": "no-store",
};

export const loader = async ({ request }) => {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: corsHeaders,
    });
  }

  let cors = (response) => response;

  const respond = (data, status = 200) =>
    cors(
      Response.json(data, {
        status,
        headers: corsHeaders,
      })
    );

  try {
    const authentication =
      await authenticate.public.customerAccount(request);

    cors = authentication.cors;

    const customerId =
      authentication.sessionToken?.sub;

    const destination =
      authentication.sessionToken?.dest;

    if (
      typeof customerId !== "string" ||
      !/^gid:\/\/shopify\/Customer\/\d+$/.test(customerId)
    ) {
      return respond({
        success: false,
        error: "Keine gültige Kundenanmeldung.",
      }, 401);
    }

    let shop;

    try {
      const normalizedDestination =
        destination === ALLOWED_SHOP
          ? `https://${ALLOWED_SHOP}`
          : destination;

      const url = new URL(normalizedDestination);

      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port
      ) {
        throw new Error("INVALID_DESTINATION");
      }

      shop = url.hostname.toLowerCase();
    } catch {
      return respond({
        success: false,
        error: "Ungültige Anmeldung.",
      }, 403);
    }

    if (shop !== ALLOWED_SHOP) {
      return respond({
        success: false,
        error: "Zugriff nicht erlaubt.",
      }, 403);
    }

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

    if (
      !announcement?.enabled ||
      !announcement.message.trim()
    ) {
      return respond({
        success: true,
        announcement: null,
      });
    }

    return respond({
      success: true,
      announcement,
    });

  } catch (error) {
    if (error instanceof Response) {
      throw error;
    }

    console.error("ANNOUNCEMENT LOAD ERROR:", error);

    return respond({
      success: false,
      error: "Mitteilung konnte nicht geladen werden.",
    }, 500);
  }
};

export const action = async ({ request }) => {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: corsHeaders,
    });
  }

  return Response.json({
    success: false,
    error: "Methode nicht erlaubt.",
  }, {
    status: 405,
    headers: {
      ...corsHeaders,
      Allow: "GET, OPTIONS",
    },
  });
};
