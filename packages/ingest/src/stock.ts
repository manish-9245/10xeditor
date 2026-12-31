/**
 * Stock / Creative-Commons search interface. No provider is bundled and
 * no API key is required by default: providers register an adapter, and
 * every result MUST carry licence + provenance before it can be ingested.
 * The builtin stub returns no results rather than inventing media.
 */
import { IngestError, type Provenance } from "./types.ts";
import { validatePublicHttpsUrl } from "./url-security.ts";

export interface StockResult {
  id: string;
  title: string;
  kind: "video" | "audio" | "image";
  previewUrl?: string;
  downloadUrl: string;
  licence: string; // e.g. "CC0", "CC BY 4.0", "Pexels License"
  attribution?: string;
  provider: string;
}

export interface StockProvider {
  id: string;
  label: string;
  search(query: string, kind: StockResult["kind"]): Promise<StockResult[]>;
}

export const builtinStockProvider: StockProvider = {
  id: "none",
  label: "No stock provider configured (add a CC/stock adapter; no key required for CC sources)",
  async search() { return []; },
};

// Licence families that permit use in an export. CC BY-NC / BY-ND (and
// combinations) are deliberately absent: non-commercial / no-derivatives
// terms do not clear a general export. Proprietary stock licences
// (Pexels/Pixabay/Unsplash-style) are a licence, not Creative Commons,
// and are recorded as such.
const CC_LICENCE = /^(cc0\b|cc by(-sa)?(?=$|[\s(])|public domain\b)/i;
const STOCK_LICENCE = /\b(pexels|pixabay|unsplash)\b/i;

/**
 * Validate a stock result and build its provenance record. The licence
 * string alone never confirms rights: `rightsConfirmed` stays false
 * until the user confirms (pass `{ rightsConfirmed: true }` from the
 * confirmation UI), so the export gate holds until then.
 */
export function provenanceFromStock(
  result: StockResult,
  opts: { rightsConfirmed?: boolean } = {},
): Provenance {
  const parsed = validatePublicHttpsUrl(result.downloadUrl);
  if (!result.licence?.trim()) {
    throw new IngestError("licence_note_required", "Stock result has no licence; refusing ingest.");
  }
  const licence = result.licence.trim();
  const rightsBasis = CC_LICENCE.test(licence)
    ? "creative-commons" as const
    : STOCK_LICENCE.test(licence)
      ? "licensed" as const
      : "unknown" as const;
  return {
    sourceUrl: parsed.toString(),
    fetchedAt: new Date().toISOString(),
    fetcher: "stock",
    rightsBasis,
    licenceNote: result.attribution ? `${licence} — ${result.attribution}` : licence,
    rightsConfirmed: opts.rightsConfirmed === true && rightsBasis !== "unknown",
    title: result.title,
    uploader: result.provider,
  };
}
