import { createHash } from "node:crypto";

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

export function getStripeCustomerLockKey(
  shop,
  customerId
) {
  if (shop !== ALLOWED_SHOP) {
    throw new Error("INVALID_MARKTBLATT_SHOP");
  }

  if (
    typeof customerId !== "string" ||
    !/^gid:\/\/shopify\/Customer\/\d+$/.test(customerId)
  ) {
    throw new Error("INVALID_CUSTOMER_ID");
  }

  const hash = createHash("sha256")
    .update(
      `marktblatt:stripe:customer:${shop}:${customerId}`,
      "utf8"
    )
    .digest();

  return hash.readBigInt64BE(0);
}

export async function withStripeCustomerLock(
  db,
  {
    shop,
    customerId,
  },
  operation
) {
  if (
    !db ||
    typeof db.$transaction !== "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  if (typeof operation !== "function") {
    throw new Error("OPERATION_REQUIRED");
  }

  const lockKey =
    getStripeCustomerLockKey(
      shop,
      customerId
    );

  return db.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw`
        SELECT pg_try_advisory_xact_lock(
          ${lockKey}::bigint
        ) AS acquired
      `;

      if (
        !Array.isArray(rows) ||
        rows.length !== 1 ||
        typeof rows[0].acquired !== "boolean"
      ) {
        throw new Error(
          "CUSTOMER_LOCK_UNVERIFIED"
        );
      }

      if (!rows[0].acquired) {
        return {
          acquired: false,
          reason: "CUSTOMER_LOCK_BUSY",
        };
      }

      const result =
        await operation(tx);

      return {
        acquired: true,
        result,
      };
    },
    {
      maxWait: 5000,
      timeout: 120000,
    }
  );
}
