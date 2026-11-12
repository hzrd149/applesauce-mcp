/** Content-addressed ingestion: embed additions only, then remove stale records. */
import { type Connection, Index, type Table } from "@lancedb/lancedb";
import type { Document } from "@langchain/core/documents";
import type { Embeddings } from "@langchain/core/embeddings";

const BATCH_SIZE = 128;
const VECTOR_INDEX_MIN_ROWS = 1000;

/** Build an L2 index matching the LangChain adapter's query metric. */
export async function ensureVectorIndex(
  table: Table,
  changed: boolean,
): Promise<void> {
  const count = await table.countRows();
  if (count < VECTOR_INDEX_MIN_ROWS) return;
  const indices = await table.listIndices();
  const indexed = indices.some((index) => index.columns.includes("vector"));
  if (!indexed) {
    await table.createIndex("vector", {
      config: Index.ivfFlat({
        distanceType: "l2",
        numPartitions: Math.floor(Math.sqrt(count)),
      }),
    });
  } else if (changed) {
    await table.optimize();
  }
}

/**
 * Synchronize documents, migrating legacy tables on the first run.
 * Hashes include metadata and model identity so changes cannot reuse stale vectors.
 * Embedding failures leave existing rows intact; interrupted additions are retryable.
 * @param db Database connection
 * @param name Target table
 * @param documents Current complete document set
 * @param getEmbeddings Lazy embedding provider
 * @param configuration Provider/model/endpoint identity
 * @param force Replace all records for an explicit rebuild
 * @returns Counts of embedded and removed records
 */
export async function syncDocuments(
  db: Connection,
  name: string,
  documents: Document[],
  getEmbeddings: () => Promise<Embeddings>,
  configuration: string,
  force = false,
): Promise<{ embedded: number; removed: number }> {
  let table = (await db.tableNames()).includes(name)
    ? await db.openTable(name)
    : undefined;
  try {
    const fields = table
      ? (await table.schema()).fields.map((field) => field.name)
      : [];
    let replace = force || !fields.includes("_contentHash") ||
      !fields.includes("_embeddingConfig");
    if (table && !replace) {
      const sample = await table.query().select(["_embeddingConfig"]).limit(1)
        .toArray();
      replace = sample.length === 0 ||
        sample[0]._embeddingConfig !== configuration;
    }
    const existing = new Set<string>();
    if (table && !replace) {
      for (
        const row of await table.query().select(["_contentHash"]).toArray()
      ) {
        existing.add(row._contentHash);
      }
    }

    const desired = new Map<string, Document>();
    for (const document of documents) {
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(
          JSON.stringify([
            configuration,
            document.pageContent,
            document.metadata,
          ]),
        ),
      );
      const hash = Array.from(
        new Uint8Array(digest),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("");
      desired.set(hash, document);
    }
    const additions = [...desired].filter(([hash]) => !existing.has(hash));
    const removed = [...existing].filter((hash) => !desired.has(hash));

    if (documents.length === 0) {
      const count = table ? await table.countRows() : 0;
      if (table && count > 0) await table.delete("true");
      return { embedded: 0, removed: count };
    }

    // Finish all embedding requests before altering the existing table.
    const records: Record<string, unknown>[] = [];
    if (additions.length) {
      const embeddings = await getEmbeddings();
      for (let start = 0; start < additions.length; start += BATCH_SIZE) {
        const batch = additions.slice(start, start + BATCH_SIZE);
        const vectors = await embeddings.embedDocuments(
          batch.map(([, doc]) => doc.pageContent),
        );
        if (vectors.length !== batch.length) {
          throw new Error("Embedding count does not match document count");
        }
        batch.forEach(([hash, doc], index) =>
          records.push({
            ...doc.metadata,
            text: doc.pageContent,
            vector: vectors[index],
            _contentHash: hash,
            _embeddingConfig: configuration,
          })
        );
      }
    }

    if (!table || replace) {
      const previous = table;
      table = await db.createTable(name, records, { mode: "overwrite" });
      previous?.close();
    } else {
      for (let start = 0; start < records.length; start += BATCH_SIZE) {
        await table.add(records.slice(start, start + BATCH_SIZE));
      }
      for (let start = 0; start < removed.length; start += BATCH_SIZE) {
        const hashes = removed.slice(start, start + BATCH_SIZE).map((hash) =>
          `'${hash.replace(/'/g, "''")}'`
        );
        await table.delete(`_contentHash IN (${hashes.join(",")})`);
      }
    }
    await ensureVectorIndex(
      table,
      replace || additions.length > 0 || removed.length > 0,
    );
    return { embedded: additions.length, removed: removed.length };
  } finally {
    table?.close();
  }
}
