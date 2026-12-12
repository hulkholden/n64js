import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_DEMO_MANIFEST_URL,
  decompressGzip,
  fetchDemoManifest,
  fetchDemoRom,
  findDemo,
  getDemoIdFromSearch,
  isGzipBuffer,
  loadDemoById,
} from './demos.js';

function makeFakeRomBytes() {
  const bytes = new Uint8Array(64);
  bytes.set([0x80, 0x37, 0x12, 0x40], 0);
  for (let i = 4; i < bytes.length; i++) {
    bytes[i] = (i * 13) & 0xff;
  }
  return bytes;
}

function toArrayBuffer(u8) {
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

describe('getDemoIdFromSearch', () => {
  test('extracts trimmed demo id from query string', () => {
    expect(getDemoIdFromSearch('?demo=starwake')).toBe('starwake');
    expect(getDemoIdFromSearch('?foo=1&demo=solaris64&bar=2')).toBe('solaris64');
    expect(getDemoIdFromSearch('?demo=%20starwake%20')).toBe('starwake');
  });

  test('returns null when demo param is missing or blank', () => {
    expect(getDemoIdFromSearch('')).toBeNull();
    expect(getDemoIdFromSearch('?other=1')).toBeNull();
    expect(getDemoIdFromSearch('?demo=')).toBeNull();
    expect(getDemoIdFromSearch('?demo=%20%20')).toBeNull();
  });
});

describe('findDemo', () => {
  const manifest = {
    version: 1,
    demos: [
      { id: 'starwake', name: 'Starwake', rom: 'roms/Starwake.z64.gz', compression: 'gzip' },
      { id: 'solaris64', name: 'Solaris 64', rom: 'roms/solaris64.z64.gz', compression: 'gzip' },
      { id: 'invalid-entry' },
    ],
  };

  test('matches demo ids case-insensitively', () => {
    expect(findDemo(manifest, 'starwake')?.name).toBe('Starwake');
    expect(findDemo(manifest, 'Starwake')?.name).toBe('Starwake');
    expect(findDemo(manifest, 'SOLARIS64')?.name).toBe('Solaris 64');
  });

  test('returns null for unknown or incomplete demo entries', () => {
    expect(findDemo(manifest, 'missing')).toBeNull();
    expect(findDemo(manifest, 'invalid-entry')).toBeNull();
    expect(findDemo(manifest, '')).toBeNull();
  });
});

describe('gzip helpers', () => {
  test('detects gzip magic bytes vs raw N64 ROM bytes', () => {
    const raw = makeFakeRomBytes();
    const gzipped = Bun.gzipSync(raw);

    expect(isGzipBuffer(toArrayBuffer(gzipped))).toBe(true);
    expect(isGzipBuffer(toArrayBuffer(raw))).toBe(false);
    expect(isGzipBuffer(new ArrayBuffer(1))).toBe(false);
  });

  test('decompresses gzipped ROM bytes accurately', async () => {
    const raw = makeFakeRomBytes();
    const gzipped = Bun.gzipSync(raw);

    const out = await decompressGzip(toArrayBuffer(gzipped));
    expect(new Uint8Array(out)).toEqual(raw);
  });

  test('rejects corrupt gzip payload with cause', async () => {
    const corrupt = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff, 0xff]);
    let caught = null;
    try {
      await decompressGzip(toArrayBuffer(corrupt));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toContain('Failed to decompress gzipped ROM');
    expect(caught.cause).toBeDefined();
  });
});

describe('fetchDemoManifest', () => {
  test('fetches and validates a manifest', async () => {
    const payload = { version: 1, demos: [{ id: 'starwake', rom: 'roms/Starwake.z64.gz' }] };
    const fetchImpl = async (url) => {
      expect(url).toBe(DEFAULT_DEMO_MANIFEST_URL);
      return new Response(JSON.stringify(payload), { status: 200 });
    };

    const manifest = await fetchDemoManifest(DEFAULT_DEMO_MANIFEST_URL, { fetchImpl });
    expect(manifest).toEqual(payload);
  });

  test('throws on HTTP error status', async () => {
    const fetchImpl = async () => new Response('Not found', { status: 404 });
    await expect(fetchDemoManifest('https://example.test/manifest.json', { fetchImpl }))
      .rejects.toThrow('HTTP 404');
  });

  test('throws on invalid manifest schema', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ version: 1 }), { status: 200 });
    await expect(fetchDemoManifest('https://example.test/manifest.json', { fetchImpl }))
      .rejects.toThrow('expected a "demos" array');
  });
});

describe('fetchDemoRom', () => {
  test('resolves relative ROM URL and decompresses gzipped response', async () => {
    const raw = makeFakeRomBytes();
    const gzipped = Bun.gzipSync(raw);
    const requestedUrls = [];

    const fetchImpl = async (url) => {
      requestedUrls.push(url);
      return new Response(gzipped, {
        status: 200,
        headers: { 'content-type': 'application/gzip' },
      });
    };

    const romBuffer = await fetchDemoRom(
      { id: 'starwake', rom: 'roms/Starwake.z64.gz', compression: 'gzip' },
      'https://hulkholden.github.io/n64demos/manifest.json',
      { fetchImpl },
    );

    expect(requestedUrls).toEqual(['https://hulkholden.github.io/n64demos/roms/Starwake.z64.gz']);
    expect(new Uint8Array(romBuffer)).toEqual(raw);
  });

  test('infers gzip from .gz extension when compression field is omitted', async () => {
    const raw = makeFakeRomBytes();
    const gzipped = Bun.gzipSync(raw);
    const fetchImpl = async () => new Response(gzipped, { status: 200 });

    const romBuffer = await fetchDemoRom(
      { id: 'solaris64', rom: 'roms/solaris64.z64.gz' },
      'https://hulkholden.github.io/n64demos/manifest.json',
      { fetchImpl },
    );

    expect(new Uint8Array(romBuffer)).toEqual(raw);
  });

  test('skips decompression when response was already decoded by transport', async () => {
    const raw = makeFakeRomBytes();
    const fetchImpl = async () => new Response(raw, { status: 200 });

    const romBuffer = await fetchDemoRom(
      { id: 'starwake', rom: 'roms/Starwake.z64.gz', compression: 'gzip' },
      'https://hulkholden.github.io/n64demos/manifest.json',
      { fetchImpl },
    );

    expect(new Uint8Array(romBuffer)).toEqual(raw);
  });

  test('returns uncompressed .z64 ROMs unchanged', async () => {
    const raw = makeFakeRomBytes();
    const fetchImpl = async () => new Response(raw, { status: 200 });

    const romBuffer = await fetchDemoRom(
      { id: 'plain', rom: 'roms/plain.z64' },
      'https://hulkholden.github.io/n64demos/manifest.json',
      { fetchImpl },
    );

    expect(new Uint8Array(romBuffer)).toEqual(raw);
  });

  test('rejects unsupported compression algorithms', async () => {
    await expect(fetchDemoRom(
      { id: 'future', rom: 'roms/future.z64.zst', compression: 'zstd' },
      'https://hulkholden.github.io/n64demos/manifest.json',
      { fetchImpl: async () => new Response() },
    )).rejects.toThrow('Unsupported ROM compression "zstd"');
  });
});

describe('loadDemoById', () => {
  test('loads manifest, resolves demo id, and returns decompressed ROM', async () => {
    const raw = makeFakeRomBytes();
    const gzipped = Bun.gzipSync(raw);
    const manifestUrl = 'https://hulkholden.github.io/n64demos/manifest.json';

    const fetchImpl = async (url) => {
      if (url === manifestUrl) {
        return new Response(JSON.stringify({
          version: 1,
          demos: [
            { id: 'starwake', name: 'Starwake', rom: 'roms/Starwake.z64.gz', compression: 'gzip' },
            { id: 'solaris64', name: 'Solaris 64', rom: 'roms/solaris64.z64.gz', compression: 'gzip' },
          ],
        }), { status: 200 });
      }
      if (url === 'https://hulkholden.github.io/n64demos/roms/solaris64.z64.gz') {
        return new Response(gzipped, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const { demo, romBuffer } = await loadDemoById('Solaris64', { manifestUrl, fetchImpl });
    expect(demo.id).toBe('solaris64');
    expect(new Uint8Array(romBuffer)).toEqual(raw);
  });

  test('lists available demos when requested id is unknown', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({
      version: 1,
      demos: [
        { id: 'starwake', rom: 'roms/Starwake.z64.gz' },
        { id: 'solaris64', rom: 'roms/solaris64.z64.gz' },
      ],
    }), { status: 200 });

    await expect(loadDemoById('unknown', { fetchImpl }))
      .rejects.toThrow('Unknown demo "unknown". Available demos: starwake, solaris64.');
  });

  test('propagates AbortError when cancelled', async () => {
    const controller = new AbortController();
    controller.abort();

    const fetchImpl = async (_url, { signal }) => {
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      return new Response('{}', { status: 200 });
    };

    let caught = null;
    try {
      await loadDemoById('starwake', { signal: controller.signal, fetchImpl });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DOMException);
    expect(caught.name).toBe('AbortError');
  });
});
