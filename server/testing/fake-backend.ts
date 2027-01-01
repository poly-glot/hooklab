import { fieldsToObject, objectToFields } from "../utils/firestore-values.ts";

type FakeDocument = Record<string, unknown>;

export interface FakeBackend {
  documents: Map<string, FakeDocument>;
  calls: string[];
  versions: Map<string, number>;
}

interface CommitWrite {
  update: { name: string; fields: Record<string, unknown> };
  currentDocument?: { exists?: boolean; updateTime?: string };
  delete?: string;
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

function versionOf(backend: FakeBackend, path: string): string {
  return String(backend.versions.get(path) ?? 0);
}

function store(
  backend: FakeBackend,
  path: string,
  document: FakeDocument,
): void {
  backend.documents.set(path, document);
  backend.versions.set(path, Number(versionOf(backend, path)) + 1);
}

function isCurrent(
  backend: FakeBackend,
  { update, currentDocument, delete: deleted }: CommitWrite,
): boolean {
  const path = documentPath(deleted ?? update.name);
  if (currentDocument?.exists) return backend.documents.has(path);
  if (currentDocument?.exists === false) return !backend.documents.has(path);
  if (!currentDocument?.updateTime) return true;

  return versionOf(backend, path) === currentDocument.updateTime;
}

function commit(backend: FakeBackend, writes: CommitWrite[]): Response {
  if (!writes.every((write) => isCurrent(backend, write))) {
    return Response.json({ error: { status: "FAILED_PRECONDITION" } }, {
      status: 400,
    });
  }

  const writeResults = [];
  for (const { update, updateTransforms = [], delete: deleted } of writes) {
    if (deleted) {
      backend.documents.delete(documentPath(deleted));
      continue;
    }
    const path = documentPath(update.name);
    const document: FakeDocument = {
      ...backend.documents.get(path),
      ...fieldsToObject(update.fields),
    };

    for (const { fieldPath, increment } of updateTransforms) {
      document[fieldPath] = Number(document[fieldPath] ?? 0) +
        Number(increment.integerValue);
    }
    store(backend, path, document);
    writeResults.push({
      transformResults: updateTransforms.map(({ fieldPath }) => ({
        integerValue: String(document[fieldPath]),
      })),
    });
  }

  return Response.json({ writeResults });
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
    store(backend, `${path}/${id}`, fieldsToObject(fields));
    return Response.json({ name: `${path}/${id}` });
  }
  if (request.method === "PATCH") {
    const { fields } = await request.json();
    store(backend, path, {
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

  return Response.json({
    fields: objectToFields(document),
    updateTime: versionOf(backend, path),
  });
}

export async function withFakeBackend(
  documents: Record<string, FakeDocument>,
  run: (backend: FakeBackend) => Promise<void>,
  answerOther: (request: Request) => unknown = () => ({}),
): Promise<void> {
  const backend: FakeBackend = {
    documents: new Map(Object.entries(documents)),
    calls: [],
    versions: new Map(),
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
