import { fieldsToObject, objectToFields } from "../utils/firestore-values.ts";

type FakeDocument = Record<string, unknown>;

export interface FakeBackend {
  documents: Map<string, FakeDocument>;
  calls: string[];
}

interface CommitWrite {
  update: { name: string; fields: Record<string, unknown> };
  updateTransforms?: {
    fieldPath: string;
    increment: { integerValue: string };
  }[];
}

interface FieldFilter {
  fieldFilter: { field: { fieldPath: string }; op: string; value: unknown };
}

const DOCUMENT_ROOT = "/documents/";

function documentPath(name: string): string {
  return name.slice(name.indexOf(DOCUMENT_ROOT) + DOCUMENT_ROOT.length);
}

function commit(backend: FakeBackend, writes: CommitWrite[]): Response {
  for (const { update, updateTransforms = [] } of writes) {
    const path = documentPath(update.name);
    const document = {
      ...backend.documents.get(path),
      ...fieldsToObject(update.fields),
    };

    for (const { fieldPath, increment } of updateTransforms) {
      document[fieldPath] = Number(document[fieldPath] ?? 0) +
        Number(increment.integerValue);
    }
    backend.documents.set(path, document);
  }

  return Response.json({});
}

function runQuery(
  backend: FakeBackend,
  { from, where }: {
    from: { collectionId: string }[];
    where: FieldFilter & { compositeFilter?: { filters: FieldFilter[] } };
  },
): Response {
  const filters = where.compositeFilter?.filters ?? [where];
  const matches = [...backend.documents].filter(([path, document]) =>
    path.startsWith(`${from[0].collectionId}/`) &&
    filters.every(({ fieldFilter: { field, op, value } }) => {
      const expected = fieldsToObject({ value }).value as string;
      const actual = document[field.fieldPath] as string;
      return op === "LESS_THAN" ? actual < expected : actual === expected;
    })
  );

  return Response.json(matches.map(([path, document]) => ({
    document: { name: path, fields: objectToFields(document) },
  })));
}

async function answerFirestore(
  backend: FakeBackend,
  request: Request,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname.endsWith(":commit")) {
    return commit(backend, (await request.json()).writes);
  }
  if (pathname.endsWith(":runQuery")) {
    return runQuery(backend, (await request.json()).structuredQuery);
  }

  const path = documentPath(pathname);
  if (request.method === "POST") {
    const id = crypto.randomUUID();
    const { fields } = await request.json();
    backend.documents.set(`${path}/${id}`, fieldsToObject(fields));
    return Response.json({ name: `${path}/${id}` });
  }
  if (request.method === "PATCH") {
    const { fields } = await request.json();
    backend.documents.set(path, {
      ...backend.documents.get(path),
      ...fieldsToObject(fields),
    });
    return Response.json({ name: path });
  }
  if (request.method === "DELETE") {
    backend.documents.delete(path);
    return Response.json({});
  }

  const document = backend.documents.get(path);
  if (!document) return Response.json({}, { status: 404 });

  return Response.json({ fields: objectToFields(document) });
}

export async function withFakeBackend(
  documents: Record<string, FakeDocument>,
  run: (backend: FakeBackend) => Promise<void>,
  answerOther: (request: Request) => unknown = () => ({}),
): Promise<void> {
  const backend: FakeBackend = {
    documents: new Map(Object.entries(documents)),
    calls: [],
  };
  const realFetch = globalThis.fetch;

  globalThis.fetch = (input, init) => {
    const request = new Request(input as string, init);
    backend.calls.push(request.url);

    if (request.url.includes("metadata.google.internal")) {
      return Promise.resolve(
        Response.json({ access_token: "test", expires_in: 3600 }),
      );
    }
    if (request.url.includes(DOCUMENT_ROOT.slice(0, -1))) {
      return answerFirestore(backend, request);
    }
    return Promise.resolve(Response.json(answerOther(request)));
  };

  try {
    await run(backend);
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    globalThis.fetch = realFetch;
  }
}
