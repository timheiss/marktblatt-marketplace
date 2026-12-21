export function evaluateStripeSubscriptionStatus(
  subscription,
  now = Date.now()
) {
  if (
    !subscription ||
    subscription.livemode !== true ||
    !Number.isFinite(now)
  ) {
    return "uncertain";
  }

  const status = subscription.status;

  if (
    status === "canceled" ||
    status === "incomplete_expired"
  ) {
    return "ended";
  }

  if (status !== "active") {
    return "uncertain";
  }

  const items = subscription.items;

  if (
    !items ||
    items.has_more !== false ||
    !Array.isArray(items.data) ||
    items.data.length === 0
  ) {
    return "uncertain";
  }

  const validPeriods = items.data.every((item) =>
    Number.isSafeInteger(item.current_period_start) &&
    Number.isSafeInteger(item.current_period_end) &&
    item.current_period_start < item.current_period_end &&
    item.current_period_start * 1000 <= now &&
    item.current_period_end * 1000 > now
  );

  if (!validPeriods) {
    return "uncertain";
  }

  return "valid";
}

export function decideBusinessCustomerTag(
  subscriptions,
  { complete = false } = {}
) {
  if (
    !Array.isArray(subscriptions) ||
    complete !== true
  ) {
    return "unchanged";
  }

  if (subscriptions.includes("valid")) {
    return "add";
  }

  if (
    subscriptions.length > 0 &&
    subscriptions.every(
      (status) => status === "ended"
    )
  ) {
    return "remove";
  }

  return "unchanged";
}
