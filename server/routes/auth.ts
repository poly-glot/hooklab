/**
 * Auth routes — simplified.
 *
 * Authentication is handled entirely by Firebase Auth on the client.
 * The server only verifies Firebase ID tokens — no register/login endpoints.
 * This eliminates the custom password hashing, in-memory user store,
 * and custom JWT token creation.
 */

import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.ts";
import { changeEndpoints, draftEndpoint } from "../services/endpoint-limit.ts";
import { type DocumentWrite, getUser } from "../services/firebase-admin.ts";
import { fsNow } from "../utils/firestore-values.ts";
import { checkEndpointQuota } from "../utils/quota.ts";
import type { ContextVariables, FirestoreEndpoint } from "../types.ts";

const auth = new Hono<{ Variables: ContextVariables }>();

const SAMPLE_ENDPOINTS = [
  { name: "Payment Webhooks", requestCount: 8 },
  { name: "Order Notifications", requestCount: 6 },
  { name: "User Signups", requestCount: 5 },
  { name: "Stripe Events", requestCount: 7 },
  { name: "GitHub Push Events", requestCount: 4 },
  { name: "Slack Alerts", requestCount: 3 },
];

const SAMPLE_METHODS = ["POST", "GET", "PUT"];

function sampleExecutions(
  { id, userId }: FirestoreEndpoint,
): DocumentWrite[] {
  const now = fsNow();

  return SAMPLE_METHODS.map((method, index) => ({
    collection: "executions",
    docId: crypto.randomUUID(),
    data: {
      endpointId: id,
      userId,
      method,
      url: `/w/${id}`,
      headers: { "content-type": "application/json", host: "localhost" },
      query: {},
      body: JSON.stringify({ test: true, index }),
      ip: "127.0.0.1",
      responseStatus: 200,
      responseBody: '{"ok": true}',
      status: "success",
      duration: Math.floor(Math.random() * 100) + 10,
      timestamp: now,
    },
  }));
}

// GET /api/auth/me — return the authenticated user's profile from Firestore
auth.get("/me", authMiddleware, async (c) => {
  const userId = c.get("userId") as string;
  const user = await getUser(userId);

  if (!user) {
    return c.json({ error: "User not found" }, 404);
  }

  return c.json({
    user: {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      isAnonymous: user.isAnonymous,
      createdAt: user.createdAt,
    },
  });
});

// POST /api/auth/seed — seed demo data for guest users
auth.post("/seed", authMiddleware, async (c) => {
  const userId = c.get("userId");

  const isAnonymous = c.get("isAnonymous");

  const outcome = await changeEndpoints(userId, ({ ownedCount, user }) => {
    if (user?.seeded) return null;

    const { maxEndpoints } = checkEndpointQuota(ownedCount, isAnonymous);
    const samples = SAMPLE_ENDPOINTS
      .slice(0, Math.max(0, maxEndpoints - ownedCount))
      .map(({ name, requestCount }) =>
        draftEndpoint(userId, name, { totalExecutions: requestCount })
      );

    return {
      created: samples,
      otherWrites: samples.flatMap(sampleExecutions),
      userFields: { seeded: true },
    };
  });

  if (outcome === "busy") {
    return c.json({ error: "Your endpoints are changing. Try again." }, 503);
  }

  return c.json({
    success: true,
    message: outcome === "changed" ? "Demo data created" : "Already seeded",
  });
});

export default auth;
