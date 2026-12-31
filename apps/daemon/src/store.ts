import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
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
  /** Serialises put() so concurrent writes never share a temp file/rename. */
  #queue: Promise<void> = Promise.resolve();
  #tmpCounter = 0;

  constructor(file: string) {
    this.#file = file;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      // Only a missing file means "start empty". A corrupt/unreadable file
      // must fail startup: starting empty would let the first put()
      // silently overwrite the persisted projects.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error(
        `cannot read TENX_DATA_FILE "${file}": ${e instanceof Error ? e.message : String(e)}`,
        { cause: e },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new Error(
        `TENX_DATA_FILE "${file}" is not valid JSON (${e instanceof Error ? e.message : String(e)}); ` +
          "refusing to start empty and overwrite it",
        { cause: e },
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || !Array.isArray((parsed as { projects?: unknown }).projects)) {
      throw new Error(
        `TENX_DATA_FILE "${file}" has an unexpected shape (expected {"projects": [...]}); ` +
          "refusing to start empty and overwrite it",
      );
    }
    for (const project of (parsed as { projects: unknown[] }).projects) {
      if (!project || typeof project !== "object"
        || typeof (project as { id?: unknown }).id !== "string"
        || !(project as { id: string }).id) {
        throw new Error(`TENX_DATA_FILE "${file}" contains a project without a string id; refusing to start`);
      }
      const id = (project as { id: string }).id;
      if (this.#projects.has(id)) {
        throw new Error(`TENX_DATA_FILE "${file}" contains duplicate project id "${id}"; refusing to start`);
      }
      this.#projects.set(id, project as Project);
    }
  }

  list(): Project[] {
    return [...this.#projects.values()];
  }
  get(id: string): Project | undefined {
    return this.#projects.get(id);
  }
  put(project: Project): Promise<void> {
    const task = this.#queue.then(() => this.#persist(project));
    // A failed write must not poison the queue for later puts.
    this.#queue = task.catch(() => undefined);
    return task;
  }

  async #persist(project: Project): Promise<void> {
    // Build the next state without touching the live map: if any filesystem
    // step fails, get()/list() keep returning only persisted projects.
    const next = new Map(this.#projects);
    next.set(project.id, project);
    await mkdir(dirname(this.#file), { recursive: true });
    this.#tmpCounter += 1;
    const tmp = `${this.#file}.${process.pid}.${this.#tmpCounter}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify({ projects: [...next.values()] }, null, 2), "utf8");
      await rename(tmp, this.#file);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    }
    this.#projects = next;
  }
}
