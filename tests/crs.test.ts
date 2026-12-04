import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { detectCrs, getProjectionConverter, toWGS84 } from '../src/crs.js';

// ─── fixtures ────────────────────────────────────────────────────────────────

/** Plain GeoJSON — no CRS information whatsoever */
const vanillaGeoJSON = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: 'Null Island' },
      geometry: { type: 'Point', coordinates: [0, 0] },
    },
  ],
};

/**
 * JSON-FG feature collection with a coordRefSys URI (EPSG:27700 – British National Grid).
 * Mirrors the real OGC airports example.
 */
const jsonfgUriCollection = {
  type: 'FeatureCollection',
  conformsTo: ['http://www.opengis.net/spec/json-fg-1/0.3/conf/core'],
  coordRefSys: 'http://www.opengis.net/def/crs/EPSG/0/27700',
  features: [
    {
      type: 'Feature',
      id: 1,
      properties: { name: 'Papa Stour Airstrip' },
      place: { type: 'Point', coordinates: [417057.93, 1159772.2] },
      geometry: { type: 'Point', coordinates: [-1.6930015, 60.3216821] },
    },
  ],
};

/**
 * JSON-FG feature collection with a coordRefSys Reference object (with epoch).
 * Uses EPSG:4258 (ETRS89) — a common non-WGS84, non-trivial CRS.
 */
const jsonfgReferenceCollection = {
  type: 'FeatureCollection',
  coordRefSys: {
    type: 'Reference',
    href: 'http://www.opengis.net/def/crs/EPSG/0/4258',
    epoch: 2016.47,
  },
  features: [],
};

/**
 * JSON-FG feature collection with a compound (array) coordRefSys.
 * The first component is a Reference with epoch, the second is a plain URI.
 */
const jsonfgCompoundCollection = {
  type: 'FeatureCollection',
  coordRefSys: [
    { type: 'Reference', href: 'http://www.opengis.net/def/crs/EPSG/0/4258', epoch: 2016.47 },
    'http://www.opengis.net/def/crs/EPSG/0/7837',
  ],
  features: [],
};

/**
 * Legacy GeoJSON with the obsolete "crs" property (as produced by many GIS tools,
 * e.g. the EPSG:5514 Czech Krovak sample in demo/epsg5514-example.geojson).
 */
const legacyCrsCollection = {
  type: 'FeatureCollection',
  crs: { type: 'name', properties: { name: 'urn:ogc:def:crs:EPSG::5514' } },
  features: [
    {
      type: 'Feature',
      properties: {},
      geometry: { type: 'Point', coordinates: [-785371.81, -1062509.79] },
    },
  ],
};

// ─── helpers ─────────────────────────────────────────────────────────────────

/**
 * Build a minimal mock proj4 instance.
 *
 * @param registered - when true, `defs(key)` returns a non-empty string (the
 *   projection is already known to the instance); when false it returns undefined.
 */
function makeMockProj4(registered: boolean) {
  const forward = vi.fn((coords: number[]) => coords); // identity transform
  const converter = { forward };
  const instance = vi.fn().mockReturnValue(converter) as any;
  instance.defs = vi.fn().mockReturnValue(registered ? '+proj=longlat +datum=NAD83 +no_defs' : undefined);
  return { instance, converter, forward };
}

// ─── detectCrs ───────────────────────────────────────────────────────────────

describe('detectCrs', () => {
  describe('1. vanilla GeoJSON — CRS code must not be entered', () => {
    it('returns null for a plain FeatureCollection', () => {
      expect(detectCrs(vanillaGeoJSON)).toBeNull();
    });

    it('returns null for a plain Feature', () => {
      expect(detectCrs({ type: 'Feature', geometry: null, properties: {} })).toBeNull();
    });

    it('returns null for null input', () => {
      expect(detectCrs(null)).toBeNull();
    });

    it('returns null for a non-object input', () => {
      expect(detectCrs('GeoJSON string')).toBeNull();
    });
  });

  describe('2. JSON-FG coordRefSys', () => {
    it('detects CRS from a simple URI string', () => {
      expect(detectCrs(jsonfgUriCollection)).toEqual({ epsgCode: 27700 });
    });

    it('detects CRS from a Reference object (returns epoch too)', () => {
      expect(detectCrs(jsonfgReferenceCollection)).toEqual({ epsgCode: 4258, epoch: 2016.47 });
    });

    it('detects CRS from a compound array (picks the first non-WGS84 component)', () => {
      expect(detectCrs(jsonfgCompoundCollection)).toEqual({ epsgCode: 4258, epoch: 2016.47 });
    });

    it('returns null for the WGS84 OGC:CRS84 URI', () => {
      expect(detectCrs({ coordRefSys: 'http://www.opengis.net/def/crs/OGC/0/CRS84' })).toBeNull();
    });

    it('returns null for the WGS84 OGC:CRS84h URI (3D)', () => {
      expect(detectCrs({ coordRefSys: 'http://www.opengis.net/def/crs/OGC/0/CRS84h' })).toBeNull();
    });

    it('returns null for EPSG:4326 (WGS84)', () => {
      expect(detectCrs({ coordRefSys: 'http://www.opengis.net/def/crs/EPSG/0/4326' })).toBeNull();
    });

    it('coordRefSys takes priority over a legacy crs property', () => {
      const data = {
        coordRefSys: 'http://www.opengis.net/def/crs/EPSG/0/27700',
        crs: { type: 'name', properties: { name: 'urn:ogc:def:crs:EPSG::5514' } },
      };
      expect(detectCrs(data)).toEqual({ epsgCode: 27700 });
    });
  });

  describe('3. legacy GeoJSON crs property', () => {
    it('detects CRS from a legacy urn-format name', () => {
      expect(detectCrs(legacyCrsCollection)).toEqual({ epsgCode: 5514 });
    });

    it('detects CRS from an EPSG: short form name', () => {
      const data = { crs: { type: 'name', properties: { name: 'EPSG:3857' } } };
      expect(detectCrs(data)).toEqual({ epsgCode: 3857 });
    });

    it('returns null when the legacy crs encodes WGS84', () => {
      const data = { crs: { type: 'name', properties: { name: 'EPSG:4326' } } };
      expect(detectCrs(data)).toBeNull();
    });

    it('returns null for a legacy crs with unknown type', () => {
      const data = { crs: { type: 'link', properties: { href: 'http://example.com/crs' } } };
      expect(detectCrs(data)).toBeNull();
    });
  });
});

// ─── getProjectionConverter ───────────────────────────────────────────────────

describe('getProjectionConverter', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('2. JSON-FG / legacy — OOTB projection (EPSG:4269)', () => {
    it('does NOT fetch from epsg.io when the projection is already registered in proj4', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      // proj4.defs('EPSG:4269') returns a truthy string → already known
      const { instance, converter } = makeMockProj4(true);

      const result = await getProjectionConverter({ epsgCode: 4269 }, instance);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(instance.defs).toHaveBeenCalledWith('EPSG:4269');
      expect(instance).toHaveBeenCalledWith('EPSG:4269', 'WGS84');
      expect(result).toBe(converter);
    });

    it('logs a console.warn when an epoch is supplied (not supported by proj4js)', async () => {
      vi.stubGlobal('fetch', vi.fn());
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { instance } = makeMockProj4(true);

      await getProjectionConverter({ epsgCode: 4269, epoch: 2017.23 }, instance);

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('epoch'));
      warnSpy.mockRestore();
    });
  });

  describe('2 & 3. unknown projection (EPSG:5514) — must request epsg.io', () => {
    const krovakDef =
      '+proj=krovak +lat_0=49.5 +lon_0=24.8333333333333 +alpha=30.2881397527778 ' +
      '+k=0.9999 +x_0=0 +y_0=0 +ellps=bessel +units=m +no_defs';

    beforeEach(() => {
      // Stub fetch to return a valid proj4 definition string
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true, text: async () => krovakDef }),
      );
    });

    it('fetches the proj4 definition from https://epsg.io/<code>.proj4', async () => {
      // proj4.defs('EPSG:5514') returns undefined → not registered
      const { instance } = makeMockProj4(false);

      await getProjectionConverter({ epsgCode: 5514 }, instance);

      expect(fetch).toHaveBeenCalledWith('https://epsg.io/5514.proj4');
    });

    it('registers the fetched definition with the proj4 instance', async () => {
      const { instance } = makeMockProj4(false);

      await getProjectionConverter({ epsgCode: 5514 }, instance);

      // Second defs() call should be defs(key, defStr) to register it
      expect(instance.defs).toHaveBeenCalledWith('EPSG:5514', krovakDef);
    });

    it('throws when epsg.io returns an HTTP error', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: false, status: 404 }),
      );
      const { instance } = makeMockProj4(false);

      await expect(getProjectionConverter({ epsgCode: 9999 }, instance)).rejects.toThrow(
        /EPSG:9999/,
      );
    });
  });
});

// ─── toWGS84 (integration) ───────────────────────────────────────────────────

/** Mock proj4 instance (projection already registered) whose converter shifts coordinates by +1 */
function makeShiftingProj4() {
  const converter = { forward: vi.fn((coords: number[]) => [coords[0] + 1, coords[1] + 1]) };
  const instance = vi.fn().mockReturnValue(converter) as any;
  instance.defs = vi.fn().mockReturnValue('+proj=tmerc');
  return { instance, converter };
}

const rdPlace = { type: 'Point', coordinates: [135659.487, 455786.498] };
const wgs84Geometry = { type: 'Point', coordinates: [5.105, 52.09] };

describe('toWGS84', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('leaves vanilla GeoJSON untouched, without needing proj4', async () => {
    const result = await toWGS84(vanillaGeoJSON, {});
    expect(result.data.features[0].geometry).toEqual(vanillaGeoJSON.features[0].geometry);
    expect(result.sourceCrs).toEqual([]);
  });

  it('does not reproject a JSON-FG geometry (always WGS84), even with a collection coordRefSys', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const { instance } = makeShiftingProj4();

    const result = await toWGS84(jsonfgUriCollection, { proj4: instance });

    expect(result.data.features[0].geometry.coordinates).toEqual([-1.6930015, 60.3216821]);
    expect(result.sourceCrs).toEqual([]);
    expect(instance).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not reproject the geometry of a bare JSON-FG Feature with a coordRefSys', async () => {
    const { instance } = makeShiftingProj4();
    const feature = {
      type: 'Feature',
      coordRefSys: 'http://www.opengis.net/def/crs/EPSG/0/28992',
      place: rdPlace,
      geometry: wgs84Geometry,
      properties: {},
    };

    const result = await toWGS84(feature, { proj4: instance });

    expect(result.data.geometry).toEqual(wgs84Geometry);
    expect(result.sourceCrs).toEqual([]);
  });

  it('uses the reprojected place when the geometry is null', async () => {
    const { instance } = makeShiftingProj4();
    const feature = {
      type: 'Feature',
      coordRefSys: 'http://www.opengis.net/def/crs/EPSG/0/28992',
      place: rdPlace,
      geometry: null,
      properties: {},
    };

    const result = await toWGS84(feature, { proj4: instance });

    expect(result.data.geometry.coordinates).toEqual([135660.487, 455787.498]);
    expect(result.data.place).toEqual(rdPlace);
    expect(result.sourceCrs).toEqual([{ epsgCode: 28992 }]);
  });

  it('applies a feature-level coordRefSys even when the collection has none', async () => {
    const { instance } = makeShiftingProj4();
    const collection = {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', coordRefSys: 'EPSG:28992', place: rdPlace, geometry: null, properties: {} },
      ],
    };

    const result = await toWGS84(collection, { proj4: instance });

    expect(result.data.features[0].geometry.coordinates).toEqual([135660.487, 455787.498]);
    expect(result.sourceCrs).toEqual([{ epsgCode: 28992 }]);
  });

  it('uses a WGS84 place as is when the geometry is null', async () => {
    const feature = { type: 'Feature', place: wgs84Geometry, geometry: null, properties: {} };
    const result = await toWGS84(feature, {});
    expect(result.data.geometry).toEqual(wgs84Geometry);
  });

  it('ignores a place that is not a GeoJSON geometry type (e.g. Polyhedron)', async () => {
    const feature = {
      type: 'Feature',
      place: { type: 'Polyhedron', coordinates: [] },
      geometry: null,
      properties: {},
    };
    const result = await toWGS84(feature, {});
    expect(result.data.geometry).toBeNull();
  });

  it('reprojects the geometry of legacy GeoJSON with a crs member (EPSG:5514, fetched from epsg.io)', async () => {
    const def = '+proj=krovak +lat_0=49.5 +lon_0=24.8333333333333 +alpha=30.2881397527778 +k=0.9999 +x_0=0 +y_0=0 +ellps=bessel +units=m +no_defs';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => def });
    vi.stubGlobal('fetch', fetchMock);
    const converter = { forward: vi.fn((_coords: number[]) => [14.4, 50.1]) };
    const instance = vi.fn().mockReturnValue(converter) as any;
    instance.defs = vi.fn().mockReturnValue(undefined);

    const result = await toWGS84(legacyCrsCollection, { proj4: instance });

    expect(result.data.features[0].geometry.coordinates).toEqual([14.4, 50.1]);
    expect(result.sourceCrs).toEqual([{ epsgCode: 5514 }]);
  });

  it('reprojects the geometry with an explicit override CRS', async () => {
    const { instance } = makeShiftingProj4();
    const result = await toWGS84(vanillaGeoJSON, { override: { epsgCode: 27700 }, proj4: instance });
    expect(result.data.features[0].geometry.coordinates).toEqual([1, 1]);
    expect(result.sourceCrs).toEqual([{ epsgCode: 27700 }]);
  });

  it('throws when a transformation is needed but proj4 is not available', async () => {
    await expect(toWGS84(legacyCrsCollection, {})).rejects.toThrow(/proj4js is required/);
  });
});
