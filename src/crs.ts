export interface CrsInfo {
  epsgCode: number;
  epoch?: number;
}

const WGS84_EPSG_CODES = new Set([4326, 4979]);

const proj4DefCache = new Map<number, string>();

function extractEpsgCode(uri: string): number | null {
  // http(s)://www.opengis.net/def/crs/EPSG/0/5514
  let m = uri.match(/\/crs\/EPSG\/[^/]+\/(\d+)$/i);
  if (m) return parseInt(m[1], 10);
  // urn:ogc:def:crs:EPSG::5514
  m = uri.match(/urn:ogc:def:crs:EPSG::(\d+)$/i);
  if (m) return parseInt(m[1], 10);
  // EPSG:5514
  m = uri.match(/^EPSG:(\d+)$/);
  if (m) return parseInt(m[1], 10);
  return null;
}

function isWgs84(uri: string): boolean {
  const code = extractEpsgCode(uri);
  if (code !== null) return WGS84_EPSG_CODES.has(code);
  return /\/OGC\/[^/]+\/CRS84h?$/i.test(uri) || /urn:ogc:def:crs:OGC:[^:]*:CRS84h?$/i.test(uri);
}

function parseSingleCrs(value: unknown): CrsInfo | null {
  if (typeof value === 'string') {
    if (isWgs84(value)) return null;
    const code = extractEpsgCode(value);
    return code !== null ? {epsgCode: code} : null;
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (obj['type'] === 'Reference' && typeof obj['href'] === 'string') {
      if (isWgs84(obj['href'])) return null;
      const code = extractEpsgCode(obj['href']);
      if (code === null) return null;
      return {
        epsgCode: code,
        epoch: typeof obj['epoch'] === 'number' ? obj['epoch'] : undefined,
      };
    }
  }
  return null;
}

function parseCoordRefSys(coordRefSys: unknown): CrsInfo | null {
  if (Array.isArray(coordRefSys)) {
    for (const item of coordRefSys) {
      const result = parseSingleCrs(item);
      if (result !== null) return result;
    }
    return null;
  }
  return parseSingleCrs(coordRefSys);
}

function parseLegacyCrs(crs: unknown): CrsInfo | null {
  if (!crs || typeof crs !== 'object') return null;
  const obj = crs as Record<string, unknown>;
  if (obj['type'] !== 'name') return null;
  const props = obj['properties'];
  if (!props || typeof props !== 'object') return null;
  const name = (props as Record<string, unknown>)['name'];
  if (typeof name !== 'string') return null;
  if (isWgs84(name)) return null;
  const code = extractEpsgCode(name);
  return code !== null ? {epsgCode: code} : null;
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
export function detectCrs(data: unknown): CrsInfo | null {
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;

  if ('coordRefSys' in obj) {
    const result = parseCoordRefSys(obj['coordRefSys']);
    if (result !== null) return result;
  }
  if ('crs' in obj) {
    const result = parseLegacyCrs(obj['crs']);
    if (result !== null) return result;
  }
  return null;
}

/**
 * Returns a proj4 converter from the given EPSG CRS to WGS84.
 * Fetches the projection definition from epsg.io if not already registered.
 */
export async function getProjectionConverter(crsInfo: CrsInfo, proj4Instance: any): Promise<any> {
  const key = `EPSG:${crsInfo.epsgCode}`;

  if (crsInfo.epoch !== undefined) {
    console.warn(`CRS epoch ${crsInfo.epoch} ignored — proj4js does not support coordinate epochs.`);
  }

  if (!proj4Instance.defs(key)) {
    let defStr = proj4DefCache.get(crsInfo.epsgCode);
    if (!defStr) {
      const response = await fetch(`https://epsg.io/${crsInfo.epsgCode}.proj4`);
      if (!response.ok) {
        throw new Error(
          `Unknown CRS EPSG:${crsInfo.epsgCode} — could not retrieve a definition from epsg.io (HTTP ${response.status})`
        );
      }
      defStr = (await response.text()).trim();
      if (!defStr) {
        throw new Error(`Unknown CRS EPSG:${crsInfo.epsgCode} — epsg.io returned an empty definition`);
      }
      proj4DefCache.set(crsInfo.epsgCode, defStr);
    }
    proj4Instance.defs(key, defStr);
  }

  return proj4Instance(key, 'WGS84');
}

function transformCoords(coords: number[], converter: any): number[] {
  const projected: number[] = converter.forward(coords.slice(0, 2));
  return coords.length > 2 ? [projected[0], projected[1], coords[2]] : [projected[0], projected[1]];
}

function transformGeometry(geometry: any, converter: any): any {
  if (!geometry) return geometry;
  switch (geometry.type) {
    case 'Point':
      return {...geometry, coordinates: transformCoords(geometry.coordinates, converter)};
    case 'MultiPoint':
    case 'LineString':
      return {
        ...geometry,
        coordinates: geometry.coordinates.map((c: number[]) => transformCoords(c, converter)),
      };
    case 'MultiLineString':
    case 'Polygon':
      return {
        ...geometry,
        coordinates: geometry.coordinates.map((r: number[][]) =>
          r.map((c: number[]) => transformCoords(c, converter))
        ),
      };
    case 'MultiPolygon':
      return {
        ...geometry,
        coordinates: geometry.coordinates.map((p: number[][][]) =>
          p.map((r: number[][]) => r.map((c: number[]) => transformCoords(c, converter)))
        ),
      };
    case 'GeometryCollection':
      return {
        ...geometry,
        geometries: geometry.geometries.map((g: any) => transformGeometry(g, converter)),
      };
    default:
      return geometry;
  }
}

const GEOJSON_GEOMETRY_TYPES = new Set([
  'Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon', 'GeometryCollection',
]);

function isGeoJsonGeometry(geometry: any): boolean {
  return geometry !== null && typeof geometry === 'object' && GEOJSON_GEOMETRY_TYPES.has(geometry.type);
}

/**
 * Where the coordinates of a FeatureCollection or Feature are, and in which CRS:
 *
 * - A JSON-FG `coordRefSys` applies to `place` only: `geometry` is always WGS84 (CRS84). A
 *   `coordRefSys` on a feature overrides the one on its collection.
 * - A legacy GeoJSON `crs` (and the explicit `coordRefSys` override option) applies to `geometry`.
 */
interface CrsScope {
  /** CRS of `geometry` (null: WGS84) */
  geometryCrs: CrsInfo | null;
  /** CRS of `place` (null: WGS84) */
  placeCrs: CrsInfo | null;
}

function parseCrsScope(obj: any, parent: CrsScope, override: CrsInfo | null): CrsScope {
  if (override) {
    return {geometryCrs: override, placeCrs: override};
  }
  let {geometryCrs, placeCrs} = parent;
  if (obj && typeof obj === 'object') {
    if ('coordRefSys' in obj) {
      placeCrs = parseCoordRefSys(obj['coordRefSys']);
    }
    if ('crs' in obj) {
      geometryCrs = parseLegacyCrs(obj['crs']);
    }
  }
  return {geometryCrs, placeCrs};
}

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
export async function toWGS84(
  data: any,
  options: { override?: CrsInfo | null, proj4?: any } = {},
): Promise<WGS84Result> {
  const override = options.override ?? null;
  const converters = new Map<number, Promise<any>>();
  const sourceCrs = new Map<number, CrsInfo>();

  const transform = async (geometry: any, crs: CrsInfo | null): Promise<any> => {
    if (crs === null) {
      return geometry;
    }
    if (!options.proj4) {
      throw new Error(
        'proj4js is required for CRS transformation — include it via <script src="..."> or install it as a dependency'
      );
    }
    let converter = converters.get(crs.epsgCode);
    if (!converter) {
      converter = getProjectionConverter(crs, options.proj4);
      converters.set(crs.epsgCode, converter);
    }
    const result = transformGeometry(geometry, await converter);
    sourceCrs.set(crs.epsgCode, crs);
    return result;
  };

  const transformFeature = async (feature: any, parentScope: CrsScope): Promise<any> => {
    if (!feature || typeof feature !== 'object') {
      return feature;
    }
    const scope = parseCrsScope(feature, parentScope, override);
    if (feature.geometry != null) {
      return {...feature, geometry: await transform(feature.geometry, scope.geometryCrs)};
    }
    if (isGeoJsonGeometry(feature.place)) {
      return {...feature, geometry: await transform(feature.place, scope.placeCrs)};
    }
    return feature;
  };

  const rootScope = parseCrsScope(data, {geometryCrs: null, placeCrs: null}, override);
  let result = data;
  if (data?.type === 'FeatureCollection') {
    result = {
      ...data,
      features: await Promise.all((data.features ?? []).map((f: any) => transformFeature(f, rootScope))),
    };
  } else if (data?.type === 'Feature') {
    result = await transformFeature(data, {geometryCrs: null, placeCrs: null});
  }
  return {data: result, sourceCrs: [...sourceCrs.values()]};
}
