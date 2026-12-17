/**
 * OGC WFS 2.0 key-value requests, as the sources that read WFS services (PDOK, provinces, municipalities) build them.
 * No hosts here: callers pass their endpoint and add filter, bbox, paging and output parameters.
 */

/** GeoJSON answer of a GetFeature with outputFormat=application/json; `numberMatched` when the server counts. */
export interface FeatureCollection<F> {
  features?: F[];
  numberMatched?: number;
}

/**
 * The fixed head of a WFS 2.0 GetFeature request for one feature type. Callers spread it first and add their own
 * parameters after it, so the parameter order (and the URL, a cache key) stays stable.
 */
export function getFeatureParams(typeNames: string): Record<string, string> {
  return { service: "WFS", version: "2.0.0", request: "GetFeature", typeNames };
}
