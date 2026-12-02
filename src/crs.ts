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

/** Marks a CRS that was explicitly declared as WGS84 (e.g. OGC CRS84), as opposed to none declared. */
const WGS84 = 'WGS84' as const;

/**
 * What an object declares about its CRS:
 *   - `undefined`: nothing (usable) declared
 *   - `WGS84`: explicitly WGS84, no transform needed
 *   - `CrsInfo`: a CRS that has to be transformed to WGS84
 */
type DeclaredCrs = CrsInfo | typeof WGS84 | undefined;

function isProjected(crs: DeclaredCrs): crs is CrsInfo {
  return crs !== undefined && crs !== WGS84;
}

function parseCrsUri(uri: string, epoch?: number): DeclaredCrs {
  if (isWgs84(uri)) return WGS84;
  const code = extractEpsgCode(uri);
  if (code === null) return undefined;
  return epoch !== undefined ? {epsgCode: code, epoch} : {epsgCode: code};
}

function parseSingleCrs(value: unknown): DeclaredCrs {
  if (typeof value === 'string') {
    return parseCrsUri(value);
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (obj['type'] === 'Reference' && typeof obj['href'] === 'string') {
      return parseCrsUri(obj['href'], typeof obj['epoch'] === 'number' ? obj['epoch'] : undefined);
    }
  }
  return undefined;
}

/** For a compound CRS, the first projected component wins; otherwise WGS84 if any component is WGS84. */
function parseCoordRefSys(coordRefSys: unknown): DeclaredCrs {
  if (Array.isArray(coordRefSys)) {
    let result: DeclaredCrs = undefined;
    for (const item of coordRefSys) {
      const parsed = parseSingleCrs(item);
      if (isProjected(parsed)) return parsed;
      result ??= parsed;
    }
    return result;
  }
  return parseSingleCrs(coordRefSys);
}

function parseLegacyCrs(crs: unknown): DeclaredCrs {
  if (!crs || typeof crs !== 'object') return undefined;
  const obj = crs as Record<string, unknown>;
  if (obj['type'] !== 'name') return undefined;
  const props = obj['properties'];
  if (!props || typeof props !== 'object') return undefined;
  const name = (props as Record<string, unknown>)['name'];
  if (typeof name !== 'string') return undefined;
  return parseCrsUri(name);
}

/**
 * Like {@link detectCrs}, but tells "explicitly WGS84" apart from "nothing declared",
 * which matters when a feature overrides its collection's CRS.
 */
function declaredCrs(data: unknown): DeclaredCrs {
  if (!data || typeof data !== 'object') return undefined;
  const obj = data as Record<string, unknown>;

  if ('coordRefSys' in obj) {
    const result = parseCoordRefSys(obj['coordRefSys']);
    if (result !== undefined) return result;
  }
  if ('crs' in obj) {
    const result = parseLegacyCrs(obj['crs']);
    if (result !== undefined) return result;
  }
  return undefined;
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
    if (isProjected(result)) return result;
  }
  if ('crs' in obj) {
    const result = parseLegacyCrs(obj['crs']);
    if (isProjected(result)) return result;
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

/** Geometry types that GeoJSON (and therefore Leaflet) can draw. */
const GEOJSON_GEOMETRY_TYPES = new Set([
  'Point', 'MultiPoint', 'LineString', 'MultiLineString',
  'Polygon', 'MultiPolygon', 'GeometryCollection',
]);

/**
 * Produces WGS84 `geometry` for every feature of a FeatureCollection or Feature,
 * ready to be drawn. In JSON-FG, `coordRefSys` declares the CRS of `place`, while
 * `geometry` is always WGS84 (RFC 7946). Per feature:
 *
 *   - `place` and `geometry` both present: `geometry` is already WGS84 and is kept as is.
 *   - `place` present, `geometry` null/absent: `place` is reprojected into `geometry`
 *     (only when `place` is a GeoJSON geometry type, e.g. not a `Polyhedron`).
 *   - `geometry` only: `geometry` is reprojected from the detected CRS. JSON-FG does not
 *     allow this, but it is accepted leniently for data that misuses `coordRefSys`.
 *
 * Per the JSON-FG scoping rules, individual features may carry their own `coordRefSys`
 * that overrides the collection-level one, including an explicit CRS84. A `collectionCrs`
 * of null means the collection declares no CRS (or WGS84): its features default to CRS84.
 * `place` is never modified.
 *
 * proj4 is only needed, and only required, when some feature actually has to be reprojected.
 */
export async function transformFeatureCollection(
  data: any,
  collectionCrs: CrsInfo | null,
  proj4Instance: any,
): Promise<any> {
  // Created on first use, so that a collection whose geometries are all WGS84
  // already does not trigger a projection lookup (and possibly an epsg.io fetch).
  let collectionConverter: Promise<any> | undefined;

  const converterOf = (crs: CrsInfo): Promise<any> => {
    if (!proj4Instance) {
      throw new Error(
        'proj4js is required for CRS transformation — include it via <script src="..."> or install it as a dependency'
      );
    }
    if (crs === collectionCrs) {
      collectionConverter ??= getProjectionConverter(crs, proj4Instance);
      return collectionConverter;
    }
    return getProjectionConverter(crs, proj4Instance);
  };

  /** The converter for this feature's coordinates, or null when they are already WGS84. */
  const converterFor = async (feature: any): Promise<any> => {
    const own = declaredCrs(feature);
    let crs: CrsInfo | null;
    if (own === WGS84) {
      crs = null;
    } else if (own !== undefined && own.epsgCode !== collectionCrs?.epsgCode) {
      crs = own;
    } else {
      crs = collectionCrs;
    }
    return crs === null ? null : converterOf(crs);
  };

  const toWgs84 = async (feature: any, coordinates: any): Promise<any> => {
    const converter = await converterFor(feature);
    return converter === null ? coordinates : transformGeometry(coordinates, converter);
  };

  const transformFeature = async (feature: any): Promise<any> => {
    const hasPlace = feature.place != null;
    const hasGeometry = feature.geometry != null;

    if (hasPlace && hasGeometry) {
      return feature;
    }
    if (hasPlace) {
      if (!GEOJSON_GEOMETRY_TYPES.has(feature.place.type)) {
        return feature;
      }
      return {...feature, geometry: await toWgs84(feature, feature.place)};
    }
    if (!hasGeometry) {
      return feature;
    }
    const geometry = await toWgs84(feature, feature.geometry);
    return geometry === feature.geometry ? feature : {...feature, geometry};
  };

  if (data.type === 'FeatureCollection') {
    return {...data, features: await Promise.all((data.features ?? []).map(transformFeature))};
  }
  if (data.type === 'Feature') {
    return transformFeature(data);
  }
  return data;
}
