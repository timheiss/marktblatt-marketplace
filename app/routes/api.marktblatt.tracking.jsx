import db from "../db.server.js";

import {
  authenticate,
} from "../shopify.server.js";

import {
  createTrackingAuthService,
} from "../services/tracking-auth.server.js";

import {
  readTrackingRequest,
} from "../services/tracking-request.server.js";

import {
  createTrackingRateLimiter,
} from "../services/tracking-rate-limit.server.js";

import {
  createTrackingPublicationService,
} from "../services/tracking-publication.server.js";

import {
  createTrackingStorageService,
} from "../services/tracking-storage.server.js";

import {
  createTrackingApi,
} from "../services/tracking-api.server.js";

// Shared instances for this server process.
// Do not create a new limiter or cache per request.

const auth = createTrackingAuthService({
  authenticateProxy: (request) =>
    authenticate.public.appProxy(request),
});

const rateLimiter =
  createTrackingRateLimiter();

const publication =
  createTrackingPublicationService({ db });

const storage =
  createTrackingStorageService({ db });

const api = createTrackingApi({
  auth,
  readRequest: readTrackingRequest,
  rateLimiter,
  publication,
  storage,
  env: process.env,
});

export async function loader() {
  return api.methodNotAllowed();
}

export async function action({ request }) {
  return api.handle(request);
}
