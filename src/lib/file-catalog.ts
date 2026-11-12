/** File metadata cache with edit detection and bounded parallel reads. */
import { walk } from "@std/fs/walk";

export class FileCatalog<T> {
  private readonly files = new Map<string, { version: string; value: T }>();
  private pending?: Promise<T[]>;

  constructor(
    private readonly root: string,
    private readonly match: RegExp,
    private readonly parse: (path: string, content: string) => T,
  ) {}

  /** Refresh changed files, drop deleted entries, and share concurrent refreshes. */
  async list(): Promise<T[]> {
    if (!this.pending) {
      this.pending = this.refresh().finally(() => {
        this.pending = undefined;
      });
    }
    return [...await this.pending];
  }

  private async refresh(): Promise<T[]> {
    const paths: string[] = [];
    for await (
      const entry of walk(this.root, {
        includeDirs: false,
        match: [this.match],
      })
    ) {
      if (entry.isFile) paths.push(entry.path);
    }
    const live = new Set(paths);
    for (const path of this.files.keys()) {
      if (!live.has(path)) this.files.delete(path);
    }
    const results: T[] = new Array(paths.length);
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(8, paths.length) }, async () => {
        while (cursor < paths.length) {
          const index = cursor++;
          const path = paths[index];
          try {
            const stat = await Deno.stat(path);
            const version =
              `${stat.mtime?.getTime()}:${stat.ctime?.getTime()}:${stat.size}`;
            const cached = this.files.get(path);
            if (cached?.version === version) {
              results[index] = cached.value;
            } else {
              const value = this.parse(path, await Deno.readTextFile(path));
              this.files.set(path, { version, value });
              results[index] = value;
            }
          } catch {
            this.files.delete(path);
            results[index] = this.parse(path, "");
          }
        }
      }),
    );
    return results;
  }
}
