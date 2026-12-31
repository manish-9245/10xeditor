/**
 * Ingest types. Provenance is a first-class record: anything fetched from
 * the network carries where it came from, when, and under what rights
 * assertion, so export can refuse media with no licence trail.
 */
import type { Asset } from "../../core-ir/src/index.ts";

export class IngestError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "IngestError";
    this.code = code;
  }
}

/** How the user asserts they may use fetched media. Required, never assumed. */
export type RightsBasis =
  | "own-content"        // the user made it / it is their channel
  | "licensed"           // they hold a licence (note it in licenceNote)
  | "creative-commons"   // CC / public-domain source
  | "personal-reference" // private study/reference only — NOT for export
  | "unknown";           // fetched for inspection; blocked from export

export interface Provenance {
  sourceUrl: string;
  /** Final URL after redirects, when different. */
  finalUrl?: string;
  fetchedAt: string; // ISO timestamp
  fetcher: "direct-https" | "yt-dlp" | "local-file" | "stock";
  rightsBasis: RightsBasis;
  /** Licence name/note, e.g. "CC BY 4.0", "own channel upload". */
  licenceNote?: string;
  /** User explicitly confirmed rights in UI before download. */
  rightsConfirmed: boolean;
  title?: string;
  uploader?: string;
  sha256?: string;
  sizeBytes?: number;
}

/** A core-ir Asset plus its provenance record (extra field is JSON-safe). */
export interface ProvenancedAsset extends Asset {
  provenance: Provenance;
}

export type IngestKind = "video" | "audio" | "reference" | "subtitles" | "thumbnail";

export interface RightsAssertion {
  rightsBasis: RightsBasis;
  licenceNote?: string;
  rightsConfirmed: boolean;
}

/** Throw unless the user has made an explicit rights assertion. */
export function assertRightsAssertion(r: RightsAssertion | undefined): RightsAssertion {
  if (!r || r.rightsConfirmed !== true) {
    throw new IngestError(
      "rights_not_confirmed",
      "Confirm you have the rights to download/use this media (your own content, a licence, Creative Commons, or personal reference only) before ingest.",
    );
  }
  if (!["own-content", "licensed", "creative-commons", "personal-reference", "unknown"].includes(r.rightsBasis)) {
    throw new IngestError("rights_not_confirmed", `unknown rights basis "${String(r.rightsBasis)}"`);
  }
  if (r.rightsBasis === "licensed" && !r.licenceNote?.trim()) {
    throw new IngestError("licence_note_required", "A licensed download needs a licence note (who licensed it, for what use).");
  }
  return r;
}

/**
 * Export gate: media may only leave the machine in an export when its
 * provenance shows a usable rights basis. Personal-reference and unknown
 * media can be studied and matched against, never exported.
 */
export function assertExportable(p: Provenance | undefined): void {
  if (!p) throw new IngestError("provenance_missing", "Asset has no provenance record; refusing export.");
  // Strict identity, not truthiness: malformed runtime provenance (e.g.
  // rightsConfirmed: "yes" from untrusted JSON) must never pass the gate.
  if (p.rightsConfirmed !== true) throw new IngestError("rights_not_confirmed", "Rights were never confirmed for this asset; refusing export.");
  if (!["own-content", "licensed", "creative-commons"].includes(p.rightsBasis)) {
    throw new IngestError(
      "not_exportable",
      `Asset fetched as "${p.rightsBasis}" is for reference only and cannot be used in an export. Re-ingest with a licence/own-content/CC basis, or replace it with your own media.`,
    );
  }
  if (p.rightsBasis === "licensed" && !p.licenceNote?.trim()) {
    throw new IngestError("licence_note_required", "Licensed asset has no licence note; refusing export.");
  }
}

export function isExportable(p: Provenance | undefined): boolean {
  try { assertExportable(p); return true; } catch { return false; }
}
