import { validateColour, type Issue } from "../../core-ir/src/index.ts";
import { PACK_ID_PATTERN, PACK_KINDS, type Pack } from "./types.ts";

export class PackError extends Error {
  issues: Issue[];
  constructor(issues: Issue[]) {
    super(issues.map((i) => `${i.path}: ${i.message}`).join("; "));
    this.name = "PackError";
    this.issues = issues;
  }
}

const KINDS = new Set<string>(PACK_KINDS);
const SEMVER = /^\d+\.\d+\.\d+$/;
const HEX = /^#[0-9a-fA-F]{6}$/;

function err(issues: Issue[], path: string, message: string): void {
  issues.push({ severity: "error", code: "invalid_pack", path, message });
}
function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Validate an untrusted pack manifest. Returns issues; empty means valid. */
export function validatePack(value: unknown): Issue[] {
  const issues: Issue[] = [];
  if (!isRecord(value)) {
    err(issues, "pack", "pack manifest must be a JSON object");
    return issues;
  }
  if (typeof value.id !== "string" || !PACK_ID_PATTERN.test(value.id)) {
    err(issues, "pack.id", "id must be kebab-case (lowercase letters, digits, dashes)");
  }
  if (typeof value.name !== "string" || value.name.length === 0) err(issues, "pack.name", "name is required");
  if (typeof value.version !== "string" || !SEMVER.test(value.version)) {
    err(issues, "pack.version", 'version must be semver, e.g. "1.0.0"');
  }
  if (typeof value.description !== "string" || value.description.length === 0) {
    err(issues, "pack.description", "description is required");
  }
  if (!Array.isArray(value.tags) || !value.tags.every((t) => typeof t === "string")) {
    err(issues, "pack.tags", "tags must be an array of strings");
  }
  if (value.requires !== undefined &&
      (!Array.isArray(value.requires) || !value.requires.every((t) => typeof t === "string"))) {
    err(issues, "pack.requires", "requires must be an array of capability strings");
  }
  for (const field of ["author", "license"] as const) {
    if (value[field] !== undefined && (typeof value[field] !== "string" || value[field].length === 0)) {
      err(issues, `pack.${field}`, `${field} must be a non-empty string when present`);
    }
  }
  if (typeof value.kind !== "string" || !KINDS.has(value.kind)) {
    err(issues, "pack.kind", `kind must be one of ${[...KINDS].join(", ")}`);
    return issues;
  }
  if (!isRecord(value.payload)) {
    err(issues, "pack.payload", "payload must be an object");
    return issues;
  }
  const payload = value.payload;

  switch (value.kind) {
    case "recipe": {
      if (!Array.isArray(payload.steps) || payload.steps.length === 0) {
        err(issues, "pack.payload.steps", "recipe needs at least one step");
        break;
      }
      const stepIds = new Set<string>();
      payload.steps.forEach((step: unknown, i: number) => {
        const p = `pack.payload.steps[${i}]`;
        if (!isRecord(step)) { err(issues, p, "step must be an object"); return; }
        if (typeof step.id !== "string" || !step.id) err(issues, `${p}.id`, "step id is required");
        else if (stepIds.has(step.id)) err(issues, `${p}.id`, `duplicate step id "${step.id}"`);
        else stepIds.add(step.id);
        if (typeof step.title !== "string" || !step.title) err(issues, `${p}.title`, "step title is required");
        if (typeof step.action !== "string" || !step.action) err(issues, `${p}.action`, "step action is required");
        if (step.params !== undefined && !isRecord(step.params)) err(issues, `${p}.params`, "step params must be an object when present");
      });
      break;
    }
    case "grade": {
      if (!isRecord(payload.grade)) {
        err(issues, "pack.payload.grade", "grade payload needs a grade object");
      } else {
        const grade = payload.grade;
        // validateColour checks ranges but not types: id/name/lut.name as
        // numbers (or a non-object lut/wheels) would slip through as a
        // typed ColourIR. Check the full shape here.
        if (grade.id !== undefined && typeof grade.id !== "string") err(issues, "pack.payload.grade.id", "grade id must be a string");
        if (grade.name !== undefined && typeof grade.name !== "string") err(issues, "pack.payload.grade.name", "grade name must be a string");
        if (!isRecord(grade.cdl)) err(issues, "pack.payload.grade.cdl", "grade cdl must be an object");
        if (grade.wheels !== undefined && !isRecord(grade.wheels)) {
          err(issues, "pack.payload.grade.wheels", "grade wheels must be an object when present");
        }
        if (grade.lut !== undefined) {
          if (!isRecord(grade.lut)) {
            err(issues, "pack.payload.grade.lut", "grade lut must be an object when present");
          } else {
            if (typeof grade.lut.name !== "string" || !grade.lut.name) {
              err(issues, "pack.payload.grade.lut.name", "lut name must be a non-empty string");
            }
            if (grade.lut.assetId !== undefined && (typeof grade.lut.assetId !== "string" || !grade.lut.assetId)) {
              err(issues, "pack.payload.grade.lut.assetId", "lut assetId must be a non-empty string when present");
            }
          }
        }
        for (const field of ["temperature", "tint"] as const) {
          if (grade[field] !== undefined && !isNum(grade[field])) {
            err(issues, `pack.payload.grade.${field}`, `grade ${field} must be a finite number when present`);
          }
        }
        issues.push(...validateColour(grade as never, "pack.payload.grade"));
      }
      break;
    }
    case "caption-style": {
      if (typeof payload.fontFamily !== "string" || !payload.fontFamily) err(issues, "pack.payload.fontFamily", "fontFamily is required");
      if (!isNum(payload.fontSizePx) || payload.fontSizePx < 8 || payload.fontSizePx > 200) {
        err(issues, "pack.payload.fontSizePx", "fontSizePx must be between 8 and 200");
      }
      for (const field of ["color", "highlightColor"] as const) {
        if (typeof payload[field] !== "string" || !HEX.test(payload[field] as string)) {
          err(issues, `pack.payload.${field}`, `${field} must be a #rrggbb hex colour`);
        }
      }
      if (!["bottom", "center", "top"].includes(payload.position as string)) {
        err(issues, "pack.payload.position", "position must be bottom, center or top");
      }
      if (!Number.isInteger(payload.maxWordsPerLine) || (payload.maxWordsPerLine as number) < 1 || (payload.maxWordsPerLine as number) > 12) {
        err(issues, "pack.payload.maxWordsPerLine", "maxWordsPerLine must be an integer 1-12");
      }
      if (!["none", "karaoke", "pop", "fade"].includes(payload.animation as string)) {
        err(issues, "pack.payload.animation", "animation must be none, karaoke, pop or fade");
      }
      if (payload.backgroundColor !== undefined &&
          (typeof payload.backgroundColor !== "string" || !HEX.test(payload.backgroundColor))) {
        err(issues, "pack.payload.backgroundColor", "backgroundColor must be a #rrggbb hex colour when present");
      }
      if (payload.uppercase !== undefined && typeof payload.uppercase !== "boolean") {
        err(issues, "pack.payload.uppercase", "uppercase must be a boolean when present");
      }
      break;
    }
    case "genre": {
      if (!isRecord(payload.bpm) || !isNum(payload.bpm.min) || !isNum(payload.bpm.max) || !isNum(payload.bpm.default)) {
        err(issues, "pack.payload.bpm", "bpm needs numeric min, max and default");
      } else if (payload.bpm.min < 20 || payload.bpm.max > 300 || payload.bpm.min > payload.bpm.default || payload.bpm.default > payload.bpm.max) {
        err(issues, "pack.payload.bpm", "bpm must satisfy 20 <= min <= default <= max <= 300");
      }
      if (payload.key !== undefined && (typeof payload.key !== "string" || !payload.key)) {
        err(issues, "pack.payload.key", "key must be a non-empty string when present");
      }
      for (const field of ["mood", "instruments", "chordProgression"] as const) {
        if (!Array.isArray(payload[field]) || payload[field].length === 0 ||
            !payload[field].every((v: unknown) => typeof v === "string")) {
          err(issues, `pack.payload.${field}`, `${field} must be a non-empty array of strings`);
        }
      }
      break;
    }
  }
  return issues;
}

/** Parse + validate, throwing PackError with every issue found. */
export function parsePack(value: unknown): Pack {
  const issues = validatePack(value).filter((i) => i.severity === "error");
  if (issues.length > 0) throw new PackError(issues);
  return value as Pack;
}
