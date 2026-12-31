/**
 * Stock / Creative-Commons search interface. No provider is bundled and
 * no API key is required by default: providers register an adapter, and
 * every result MUST carry licence + provenance before it can be ingested.
 * The builtin stub returns no results rather than inventing media.
 */
import { assertRightsAssertion, IngestError, type Provenance, type RightsAssertion } from "./types.ts";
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

const EXPORTABLE_LICENCES = [/^cc0/i, /^cc by(?!-nc|-nd)/i, /public domain/i, /pexels/i, /pixabay/i, /unsplash/i];

/**
 * Validate a stock result and build its provenance record. A provider's
 * licence metadata alone is NOT a user rights assertion: without an
 * explicit `rights` assertion the record is marked unconfirmed (usable
 * for reference, refused by the export gate) even for CC0 results.
 */
export function provenanceFromStock(result: StockResult, rights?: RightsAssertion): Provenance {
  validatePublicHttpsUrl(result.downloadUrl);
  if (!result.licence?.trim()) {
    throw new IngestError("licence_note_required", "Stock result has no licence; refusing ingest.");
  }
  const usable = EXPORTABLE_LICENCES.some((re) => re.test(result.licence));
  const asserted = rights ? assertRightsAssertion(rights) : undefined;
  return {
    sourceUrl: result.downloadUrl,
    fetchedAt: new Date().toISOString(),
    fetcher: "stock",
    rightsBasis: asserted ? asserted.rightsBasis : usable ? "creative-commons" : "unknown",
    licenceNote: asserted?.licenceNote ?? (result.attribution ? `${result.licence} — ${result.attribution}` : result.licence),
    rightsConfirmed: asserted !== undefined,
    title: result.title,
    uploader: result.provider,
  };
}
