/** Regression coverage for caching, syntax-only parsing, and incremental indexing. */
import { deepStrictEqual, equal, ok, rejects } from "node:assert/strict";
import { connect } from "@lancedb/lancedb";
import { Document } from "@langchain/core/documents";
import { Embeddings } from "@langchain/core/embeddings";
import { CachedEmbeddings } from "../../src/lib/cached-embeddings.ts";
import { FileCatalog } from "../../src/lib/file-catalog.ts";
import { syncDocuments } from "../../src/lib/ingest.ts";
import { parseTypeScriptFile } from "../../src/lib/ts-parser.ts";

class FakeEmbeddings extends Embeddings {
  queries = 0;
  documents = 0;
  fail = false;
  constructor() {
    super({});
  }
  override embedQuery(text: string): Promise<number[]> {
    this.queries++;
    if (this.fail) return Promise.reject(new Error("unavailable"));
    return Promise.resolve([text.length, 1, 2, 3]);
  }
  override embedDocuments(texts: string[]): Promise<number[][]> {
    this.documents += texts.length;
    if (this.fail) return Promise.reject(new Error("unavailable"));
    return Promise.resolve(texts.map((text) => [text.length, 1, 2, 3]));
  }
}

Deno.test("query cache coalesces, evicts, isolates models, and retries failures", async () => {
  const provider = new FakeEmbeddings();
  const cache = new CachedEmbeddings(provider, 2);
  const [first, second] = await Promise.all([
    cache.embedQuery("a"),
    cache.embedQuery("a"),
  ]);
  equal(provider.queries, 1);
  first[0] = 100;
  equal(second[0], 1);
  equal((await cache.embedQuery("a"))[0], 1);
  await cache.embedQuery("bb");
  await cache.embedQuery("ccc");
  await cache.embedQuery("a");
  equal(provider.queries, 4);
  provider.fail = true;
  await rejects(cache.embedQuery("retry"));
  provider.fail = false;
  await cache.embedQuery("retry");
  equal(provider.queries, 6);
  await new CachedEmbeddings(provider).embedQuery("a");
  equal(provider.queries, 7);
});

Deno.test("file catalog reuses metadata and detects edits, additions, deletions", async () => {
  const root = await Deno.makeTempDir();
  try {
    let parses = 0;
    const catalog = new FileCatalog(root, /\.md$/, (_path, text) => {
      parses++;
      return text;
    });
    await Deno.writeTextFile(`${root}/a.md`, "first");
    const [a, b] = await Promise.all([catalog.list(), catalog.list()]);
    deepStrictEqual(a, ["first"]);
    deepStrictEqual(b, a);
    await catalog.list();
    equal(parses, 1);
    await Deno.writeTextFile(`${root}/a.md`, "changed content");
    deepStrictEqual(await catalog.list(), ["changed content"]);
    equal(parses, 2);
    await Deno.writeTextFile(`${root}/b.md`, "new");
    equal((await catalog.list()).length, 2);
    equal(parses, 3);
    await Deno.remove(`${root}/a.md`);
    deepStrictEqual(await catalog.list(), ["new"]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("syntax-only extraction preserves declarations, docs, lines and TSX", async () => {
  const root = await Deno.makeTempDir();
  try {
    const path = `${root}/sample.tsx`;
    await Deno.writeTextFile(
      path,
      [
        'import { Missing } from "./nonexistent.ts";',
        "/** Function docs */",
        "export function hello(value: Missing) { return value; }",
        "export class Example {",
        "  /** Method docs */",
        "  public run() { return 1; }",
        "  private hidden() {}",
        "}",
        "export interface Shape { x: number; }",
        "export type Value = string;",
        "export const view = <div />;",
        "const internal = 0;",
      ].join("\n"),
    );
    const methods = parseTypeScriptFile(path, root);
    deepStrictEqual(methods.map((method) => method.methodName), [
      "hello",
      "Example",
      "Example.run",
      "Shape",
      "Value",
      "view",
    ]);
    equal(methods[0].jsDoc, "Function docs");
    equal(methods[0].lineNumber, 3);
    equal(methods[0].sourceFile, "sample.tsx");
    equal(methods[2].jsDoc, "Method docs");
    equal(methods[2].className, "Example");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

function doc(source: string, text: string): Document {
  return new Document({ pageContent: text, metadata: { source } });
}

Deno.test("incremental ingestion embeds only changes and preserves data on failures", async () => {
  const root = await Deno.makeTempDir();
  const db = await connect(root);
  try {
    const provider = new FakeEmbeddings();
    const get = () => Promise.resolve(provider);
    const docs = [doc("a", "one"), doc("b", "two")];
    await syncDocuments(db, "docs", docs, get, "model-a");
    equal(provider.documents, 2);
    await syncDocuments(db, "docs", docs, get, "model-a");
    equal(provider.documents, 2);
    const changed = [docs[0], doc("b", "modified"), doc("c", "new")];
    await syncDocuments(db, "docs", changed, get, "model-a");
    equal(provider.documents, 4);
    let table = await db.openTable("docs");
    equal(await table.countRows(), 3);
    deepStrictEqual(
      (await table.query().select(["text"]).toArray()).map((row) => row.text)
        .sort(),
      ["modified", "new", "one"],
    );
    table.close();
    await syncDocuments(db, "docs", [docs[0]], get, "model-a");
    equal(provider.documents, 4);
    provider.fail = true;
    await rejects(
      syncDocuments(db, "docs", [doc("d", "replacement")], get, "model-a"),
    );
    table = await db.openTable("docs");
    equal(await table.countRows(), 1);
    equal((await table.query().toArray())[0].text, "one");
    table.close();
    provider.fail = false;
    await syncDocuments(db, "docs", [docs[0]], get, "model-b");
    equal(provider.documents, 6);
    await syncDocuments(db, "docs", [docs[0]], get, "model-b", true);
    equal(provider.documents, 7);
    await syncDocuments(db, "docs", [], get, "model-b");
    table = await db.openTable("docs");
    equal(await table.countRows(), 0);
    table.close();
    await syncDocuments(db, "docs", [docs[0]], get, "model-b");
    equal(provider.documents, 8);
    const legacy = await db.createTable("legacy", [{
      text: "old",
      vector: [1, 2, 3, 4],
      source: "a",
    }]);
    legacy.close();
    await syncDocuments(db, "legacy", docs, get, "model-a");
    await syncDocuments(db, "legacy", docs, get, "model-a");
    equal(provider.documents, 10);
  } finally {
    db.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("large tables get an L2 index usable by searches; small tables stay exact", async () => {
  const root = await Deno.makeTempDir();
  const db = await connect(root);
  try {
    const provider = new FakeEmbeddings();
    const get = () => Promise.resolve(provider);
    await syncDocuments(db, "small", [doc("a", "one")], get, "test");
    const small = await db.openTable("small");
    equal((await small.listIndices()).length, 0);
    small.close();
    const docs = Array.from(
      { length: 1024 },
      (_, index) => doc(`${index}`, "x".repeat(index + 1)),
    );
    await syncDocuments(db, "large", docs, get, "test");
    const table = await db.openTable("large");
    ok(
      (await table.listIndices()).some((index) =>
        index.columns.includes("vector")
      ),
    );
    const query = [501, 1, 2, 3];
    const indexed = await table.vectorSearch(query).limit(1).toArray();
    const exact = await table.vectorSearch(query).bypassVectorIndex().limit(1)
      .toArray();
    equal(indexed[0].source, exact[0].source);
    equal(indexed[0].source, "500");
    table.close();
    await syncDocuments(
      db,
      "large",
      [...docs, doc("added", "x".repeat(1100))],
      get,
      "test",
    );
    const updated = await db.openTable("large");
    equal(
      (await updated.vectorSearch([1100, 1, 2, 3]).limit(1).toArray())[0]
        .source,
      "added",
    );
    updated.close();
  } finally {
    db.close();
    await Deno.remove(root, { recursive: true });
  }
});
