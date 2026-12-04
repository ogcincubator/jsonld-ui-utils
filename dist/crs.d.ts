export interface CrsInfo {
    epsgCode: number;
    epoch?: number;
}
/**
 * Detects the CRS from a GeoJSON/JSON-FG object.
 *
 * Checks in priority order:
 *   1. JSON-FG `coordRefSys` (URI string, Reference object, or compound array)
 *   2. Legacy GeoJSON `crs` with type "name"
 *
 * Returns null if the CRS is WGS84 or cannot be determined (no transform needed).
 */
export declare function detectCrs(data: unknown): CrsInfo | null;
/**
 * Returns a proj4 converter from the given EPSG CRS to WGS84.
 * Fetches the projection definition from epsg.io if not already registered.
 */
export declare function getProjectionConverter(crsInfo: CrsInfo, proj4Instance: any): Promise<any>;
export interface WGS84Result {
    /** The input data with every feature's `geometry` in WGS84 */
    data: any;
    /** The CRSs that were transformed from (empty if no transformation took place) */
    sourceCrs: CrsInfo[];
}
/**
 * Returns a copy of a FeatureCollection or Feature whose `geometry` members are all in WGS84,
 * ready for a plain GeoJSON renderer:
 *
 * - `geometry` is reprojected only when a legacy `crs` (or the `override`) says it is not WGS84.
 * - JSON-FG features keep their `geometry` (WGS84 by definition). When it is null, `place` is
 *   used instead (reprojected from `coordRefSys` if needed), as long as it is a GeoJSON geometry
 *   type (and not, e.g., a JSON-FG Polyhedron).
 *
 * proj4 (and, for unknown CRSs, epsg.io) are only used when a transformation is actually needed.
 */
export declare function toWGS84(data: any, options?: {
    override?: CrsInfo | null;
    proj4?: any;
}): Promise<WGS84Result>;
