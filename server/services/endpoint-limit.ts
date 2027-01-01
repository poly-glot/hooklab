import {
  DEFAULT_BODY,
  DEFAULT_CONTENT_TYPE,
  DEFAULT_SCRIPT,
  DEFAULT_STATUS_CODE,
} from "../config.ts";
import type { FirestoreEndpoint } from "../types.ts";
import { FsTimestamp } from "../utils/firestore-values.ts";
import {
  countEndpoints,
  type DocumentWrite,
  getVersionedDocument,
  writeIfUnchanged,
} from "./firebase-admin.ts";

const MAX_ATTEMPTS = 10;

interface EndpointPlan {
  created?: FirestoreEndpoint[];
  deletedId?: string;
  otherWrites?: DocumentWrite[];
  userFields?: Record<string, unknown>;
}

interface EndpointState {
  ownedCount: number;
  user: Record<string, unknown> | undefined;
}

export function draftEndpoint(
  userId: string,
  name: string,
  overrides: Partial<Pick<FirestoreEndpoint, "script" | "totalExecutions">> =
    {},
): FirestoreEndpoint {
  const now = new Date().toISOString();

  return {
    id: crypto.randomUUID(),
    name,
    userId,
    isActive: true,
    defaultStatusCode: DEFAULT_STATUS_CODE,
    defaultContentType: DEFAULT_CONTENT_TYPE,
    defaultBody: DEFAULT_BODY,
    createdAt: now,
    updatedAt: now,
    script: overrides.script ?? DEFAULT_SCRIPT,
    totalExecutions: overrides.totalExecutions ?? 0,
  };
}

function toEndpointWrite({ id, ...endpoint }: FirestoreEndpoint) {
  return {
    collection: "endpoints",
    docId: id,
    data: {
      ...endpoint,
      createdAt: new FsTimestamp(endpoint.createdAt),
      updatedAt: new FsTimestamp(endpoint.updatedAt),
    },
  };
}

export async function changeEndpoints(
  userId: string,
  plan: (
    state: EndpointState,
  ) => EndpointPlan | null | Promise<EndpointPlan | null>,
): Promise<"busy" | "changed" | "refused"> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const user = await getVersionedDocument("users", userId);
    const ownedCount = await countEndpoints(userId);
    const planned = await plan({ ownedCount, user: user?.data });
    if (!planned) return "refused";

    const { created = [], deletedId, otherWrites = [], userFields } = planned;
    const deletions = deletedId ? [{ collection: "endpoints", deletedId }] : [];
    const changed = await writeIfUnchanged(
      {
        collection: "users",
        docId: userId,
        knownUpdateTime: user?.updateTime ?? null,
        data: {
          ...userFields,
          endpointCount: ownedCount + created.length - deletions.length,
        },
      },
      [
        ...created.map(toEndpointWrite),
        ...deletions,
        ...otherWrites,
      ],
    );
    if (changed) return "changed";
  }

  return "busy";
}
