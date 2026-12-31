import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Project } from "../../../packages/core-ir/src/index.ts";

/**
 * Project storage boundary. Foundation ships in-memory + JSON-file stores;
 * SQLite replaces them behind this same interface (see docs/architecture.md).
 */
export interface ProjectStore {
  readonly kind: "memory" | "json-file";
  list(): Project[];
  get(id: string): Project | undefined;
  put(project: Project): Promise<void>;
}

export class MemoryStore implements ProjectStore {
  readonly kind = "memory" as const;
  #projects = new Map<string, Project>();
  list(): Project[] {
    return [...this.#projects.values()];
  }
  get(id: string): Project | undefined {
    return this.#projects.get(id);
  }
  async put(project: Project): Promise<void> {
    this.#projects.set(project.id, project);
  }
}

/** JSON file store with atomic tmp+rename writes. Fine for one local user. */
export class JsonFileStore implements ProjectStore {
  readonly kind = "json-file" as const;
  #file: string;
  #projects = new Map<string, Project>();

  constructor(file: string) {
    this.#file = file;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { projects?: Project[] };
      for (const project of parsed.projects ?? []) this.#projects.set(project.id, project);
    } catch {
      // Missing or unreadable file: start empty, first put() creates it.
    }
  }

  list(): Project[] {
    return [...this.#projects.values()];
  }
  get(id: string): Project | undefined {
    return this.#projects.get(id);
  }
  async put(project: Project): Promise<void> {
    this.#projects.set(project.id, project);
    await mkdir(dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.tmp`;
    await writeFile(tmp, JSON.stringify({ projects: this.list() }, null, 2), "utf8");
    await rename(tmp, this.#file);
  }
}
