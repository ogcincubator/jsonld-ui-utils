import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import proj4 from 'proj4';
import { detectCrs, getProjectionConverter, transformFeatureCollection } from '../src/crs.js';

/**
 * British National Grid with the 7-parameter Helmert shift to WGS84 (https://epsg.io/27700-1314.proj4).
 * The URI 'http://www.opengis.net/def/crs/EPSG/0/27700' only names the CRS; real proj4 needs this
 * definition to compute anything. epsg.io's default 27700 definition uses an OSTN15 grid file that
 * proj4js cannot load, and tests must not depend on the network anyway.
 */
const EPSG_27700_PROJ4 =
  '+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy ' +
  '+towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489 +units=m +no_defs';

/**
 * About 1 m in latitude. The fixture's place and geometry agree to within millimetres
 * under the definition above; a CRS mix-up would be off by degrees.
 */
const WGS84_TOLERANCE_DEG = 1e-5;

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

// ─── transformFeatureCollection (integration) ─────────────────────────────────

describe('transformFeatureCollection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A proj4 stand-in whose converter shifts x and y by +1, so its use is visible. */
  function shiftingProj4() {
    const converter = { forward: vi.fn((coords: number[]) => [coords[0] + 1, coords[1] + 1]) };
    const instance = vi.fn().mockReturnValue(converter) as any;
    instance.defs = vi.fn().mockReturnValue('+proj=tmerc'); // already registered
    return { instance, converter };
  }

  describe('place and geometry both present', () => {
    it('keeps the WGS84 geometry as is and does not look up the projection', async () => {
      vi.stubGlobal('fetch', vi.fn());
      const { instance, converter } = shiftingProj4();

      const result = await transformFeatureCollection(jsonfgUriCollection, { epsgCode: 27700 }, instance);

      expect(result.type).toBe('FeatureCollection');
      expect(result.features).toHaveLength(1);
      expect(result.features[0].geometry).toEqual({ type: 'Point', coordinates: [-1.6930015, 60.3216821] });
      expect(result.features[0].place).toEqual({ type: 'Point', coordinates: [417057.93, 1159772.2] });
      expect(converter.forward).not.toHaveBeenCalled();
      expect(instance).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });

    it('keeps the geometry of a single Feature with a feature-level coordRefSys', async () => {
      vi.stubGlobal('fetch', vi.fn());
      const { instance, converter } = shiftingProj4();
      const feature = {
        type: 'Feature',
        coordRefSys: 'http://www.opengis.net/def/crs/EPSG/0/27700',
        place: { type: 'Point', coordinates: [417057.93, 1159772.2] },
        geometry: { type: 'Point', coordinates: [-1.6930015, 60.3216821] },
        properties: {},
      };

      const result = await transformFeatureCollection(feature, { epsgCode: 27700 }, instance);

      expect(result.geometry.coordinates).toEqual([-1.6930015, 60.3216821]);
      expect(converter.forward).not.toHaveBeenCalled();
    });
  });

  describe('place present, geometry null or absent', () => {
    it('reprojects place into geometry and leaves place untouched', async () => {
      vi.stubGlobal('fetch', vi.fn());
      const { instance } = shiftingProj4();
      const collection = {
        type: 'FeatureCollection',
        coordRefSys: 'http://www.opengis.net/def/crs/EPSG/0/27700',
        features: [
          {
            type: 'Feature',
            properties: {},
            place: { type: 'Point', coordinates: [417057.93, 1159772.2] },
            geometry: null,
          },
          {
            type: 'Feature',
            properties: {},
            place: { type: 'LineString', coordinates: [[417057.93, 1159772.2], [447500.0, 1141300.0]] },
          },
        ],
      };

      const result = await transformFeatureCollection(collection, { epsgCode: 27700 }, instance);

      expect(result.features[0].geometry).toEqual({
        type: 'Point',
        coordinates: [417057.93 + 1, 1159772.2 + 1],
      });
      expect(result.features[0].place).toEqual({ type: 'Point', coordinates: [417057.93, 1159772.2] });
      expect(result.features[1].geometry).toEqual({
        type: 'LineString',
        coordinates: [[417057.93 + 1, 1159772.2 + 1], [447500.0 + 1, 1141300.0 + 1]],
      });
    });

    it('uses the feature-level coordRefSys for place when it overrides the collection one', async () => {
      vi.stubGlobal('fetch', vi.fn());
      const collectionConverter = { forward: vi.fn((c: number[]) => [c[0] + 1, c[1] + 1]) };
      const featureConverter = { forward: vi.fn((c: number[]) => [c[0] + 100, c[1] + 100]) };
      const instance = vi.fn((from: string) =>
        from === 'EPSG:27700' ? featureConverter : collectionConverter
      ) as any;
      instance.defs = vi.fn().mockReturnValue('+proj=tmerc');
      // The collection declares a different CRS; the feature's own EPSG:27700 must win.
      const collection = {
        type: 'FeatureCollection',
        coordRefSys: 'http://www.opengis.net/def/crs/EPSG/0/3857',
        features: [
          {
            type: 'Feature',
            coordRefSys: 'http://www.opengis.net/def/crs/EPSG/0/27700',
            properties: {},
            place: { type: 'Point', coordinates: [417057.93, 1159772.2] },
            geometry: null,
          },
        ],
      };

      const result = await transformFeatureCollection(collection, { epsgCode: 3857 }, instance);

      expect(result.features[0].geometry.coordinates).toEqual([417057.93 + 100, 1159772.2 + 100]);
      expect(collectionConverter.forward).not.toHaveBeenCalled();
    });

    it('leaves geometry null when place is not a GeoJSON geometry type (e.g. Polyhedron)', async () => {
      vi.stubGlobal('fetch', vi.fn());
      const { instance, converter } = shiftingProj4();
      const feature = {
        type: 'Feature',
        properties: {},
        place: {
          type: 'Polyhedron',
          coordinates: [[[
            [417057.93, 1159772.2, 0], [417067.93, 1159772.2, 0],
            [417067.93, 1159782.2, 0], [417057.93, 1159772.2, 0],
          ]]],
        },
        geometry: null,
      };

      const result = await transformFeatureCollection(feature, { epsgCode: 27700 }, instance);

      expect(result.geometry).toBeNull();
      expect(converter.forward).not.toHaveBeenCalled();
    });
  });

  describe('geometry only (lenient, not allowed by JSON-FG)', () => {
    it('reprojects geometry from the collection-level CRS', async () => {
      vi.stubGlobal('fetch', vi.fn());
      const { instance } = shiftingProj4();
      const collection = {
        type: 'FeatureCollection',
        coordRefSys: 'http://www.opengis.net/def/crs/EPSG/0/27700',
        features: [
          { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [417057.93, 1159772.2] } },
        ],
      };

      const result = await transformFeatureCollection(collection, { epsgCode: 27700 }, instance);

      expect(result.features[0].geometry.coordinates).toEqual([417057.93 + 1, 1159772.2 + 1]);
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe('CRS declared on the features', () => {
    it('keeps a feature that declares CRS84 where it is, inside an EPSG:27700 collection', async () => {
      vi.stubGlobal('fetch', vi.fn());
      const { instance, converter } = shiftingProj4();
      const collection = {
        type: 'FeatureCollection',
        coordRefSys: 'http://www.opengis.net/def/crs/EPSG/0/27700',
        features: [
          {
            type: 'Feature',
            coordRefSys: 'http://www.opengis.net/def/crs/OGC/0/CRS84',
            properties: {},
            place: { type: 'Point', coordinates: [-1.6930015, 60.3216821] },
            geometry: null,
          },
        ],
      };

      const result = await transformFeatureCollection(collection, { epsgCode: 27700 }, instance);

      expect(result.features[0].geometry).toEqual({ type: 'Point', coordinates: [-1.6930015, 60.3216821] });
      expect(converter.forward).not.toHaveBeenCalled();
      expect(instance).not.toHaveBeenCalled();
    });

    it('reprojects a feature that declares EPSG:27700 in a collection that declares no CRS', async () => {
      vi.stubGlobal('fetch', vi.fn());
      const { instance } = shiftingProj4();
      const collection = {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            coordRefSys: 'http://www.opengis.net/def/crs/EPSG/0/27700',
            properties: {},
            place: { type: 'Point', coordinates: [417057.93, 1159772.2] },
            geometry: null,
          },
        ],
      };

      const result = await transformFeatureCollection(collection, null, instance);

      expect(result.features[0].geometry.coordinates).toEqual([417057.93 + 1, 1159772.2 + 1]);
      expect(instance).toHaveBeenCalledWith('EPSG:27700', 'WGS84');
    });

    it('passes data with no CRS anywhere through without needing proj4', async () => {
      const result = await transformFeatureCollection(vanillaGeoJSON, null, undefined);

      expect(result.features[0]).toBe(vanillaGeoJSON.features[0]);
    });

    it('requires proj4 only once a feature actually has to be reprojected', async () => {
      const collection = {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            coordRefSys: 'http://www.opengis.net/def/crs/EPSG/0/27700',
            properties: {},
            place: { type: 'Point', coordinates: [417057.93, 1159772.2] },
            geometry: null,
          },
        ],
      };

      await expect(transformFeatureCollection(collection, null, undefined)).rejects.toThrow(/proj4js is required/);
    });
  });

  describe('with real proj4: EPSG:27700 place and WGS84 geometry of the same feature match', () => {
    const [fixture] = jsonfgUriCollection.features;

    beforeEach(() => {
      proj4.defs('EPSG:27700', EPSG_27700_PROJ4);
    });

    it('the place of the fixture, reprojected to WGS84, matches its geometry', () => {
      const [lon, lat] = proj4('EPSG:27700', 'WGS84', fixture.place.coordinates);
      const [expectedLon, expectedLat] = fixture.geometry.coordinates;

      expect(Math.abs(lon - expectedLon)).toBeLessThan(WGS84_TOLERANCE_DEG);
      expect(Math.abs(lat - expectedLat)).toBeLessThan(WGS84_TOLERANCE_DEG);
    });

    it('geometry drawn from place alone ends up where the original WGS84 geometry is', async () => {
      const withoutGeometry = {
        ...jsonfgUriCollection,
        features: [{ ...fixture, geometry: null }],
      };

      const fromPlace = await transformFeatureCollection(withoutGeometry, { epsgCode: 27700 }, proj4);
      const fromBoth = await transformFeatureCollection(jsonfgUriCollection, { epsgCode: 27700 }, proj4);

      const [lon, lat] = fromPlace.features[0].geometry.coordinates;
      const [expectedLon, expectedLat] = fromBoth.features[0].geometry.coordinates;
      expect(fromBoth.features[0].geometry.coordinates).toEqual(fixture.geometry.coordinates);
      expect(Math.abs(lon - expectedLon)).toBeLessThan(WGS84_TOLERANCE_DEG);
      expect(Math.abs(lat - expectedLat)).toBeLessThan(WGS84_TOLERANCE_DEG);
    });
  });

  it('transforms features when CRS is unknown (EPSG:2180, fetches from epsg.io)', async () => {
    // Use a code not exercised elsewhere in this suite so the module-level
    // proj4DefCache is empty for it and the fetch is guaranteed to fire.
    const polDef = '+proj=tmerc +lat_0=0 +lon_0=19 +k=0.9993 +x_0=500000 +y_0=-5300000 +ellps=GRS80 +units=m +no_defs';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => polDef });
    vi.stubGlobal('fetch', fetchMock);

    const converter = { forward: vi.fn((_coords: number[]) => [19.0, 52.0]) };
    const instance = vi.fn().mockReturnValue(converter) as any;
    instance.defs = vi.fn().mockReturnValue(undefined); // not registered

    const collection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {},
          geometry: { type: 'Point', coordinates: [500000, -5300000] },
        },
      ],
    };

    const result = await transformFeatureCollection(collection, { epsgCode: 2180 }, instance);

    expect(fetchMock).toHaveBeenCalledWith('https://epsg.io/2180.proj4');
    expect(result.features[0].geometry.coordinates).toEqual([19.0, 52.0]);
  });
});