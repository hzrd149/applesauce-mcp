/** Bounded, instance-scoped query cache shared by all search tables. */
import { Embeddings } from "@langchain/core/embeddings";

export class CachedEmbeddings extends Embeddings {
  private readonly queries = new Map<string, Promise<number[]>>();

  constructor(
    private readonly delegate: Embeddings,
    private readonly capacity = 256,
  ) {
    super({});
  }

  /** Document ingestion bypasses the query cache. */
  override embedDocuments(texts: string[]): Promise<number[][]> {
    return this.delegate.embedDocuments(texts);
  }

  /** Cache successful queries and coalesce concurrent requests; retry failures. */
  override async embedQuery(text: string): Promise<number[]> {
    let pending = this.queries.get(text);
    if (pending) {
      this.queries.delete(text);
    } else {
      pending = this.delegate.embedQuery(text);
    }
    this.queries.set(text, pending);
    while (this.queries.size > this.capacity) {
      this.queries.delete(this.queries.keys().next().value!);
    }
    try {
      return [...await pending];
    } catch (error) {
      if (this.queries.get(text) === pending) this.queries.delete(text);
      throw error;
    }
  }
}
