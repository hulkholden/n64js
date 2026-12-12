export const DEFAULT_DEMO_MANIFEST_URL = 'https://hulkholden.github.io/n64demos/manifest.json';

const kManifestTimeoutMs = 15_000;
const kRomTimeoutMs = 60_000;

export function getDemoIdFromSearch(search) {
  const params = new URLSearchParams(search);
  const raw = params.get('demo');
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function createRequestSignal(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (signal) {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return timeoutSignal;
}

function isAbortError(err) {
  return err instanceof DOMException && err.name === 'AbortError';
}

function isTimeoutError(err) {
  return err instanceof DOMException && err.name === 'TimeoutError';
}

export function isGzipBuffer(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 2) {
    return false;
  }
  const header = new Uint8Array(buffer, 0, 2);
  return header[0] === 0x1f && header[1] === 0x8b;
}

export async function decompressGzip(buffer) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('This browser does not support gzip decompression (DecompressionStream).');
  }
  try {
    const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).arrayBuffer();
  } catch (err) {
    throw new Error(`Failed to decompress gzipped ROM: ${err.message}`, { cause: err });
  }
}

export async function fetchDemoManifest(
  manifestUrl = DEFAULT_DEMO_MANIFEST_URL,
  { signal, fetchImpl = fetch, timeoutMs = kManifestTimeoutMs } = {},
) {
  let response;
  try {
    response = await fetchImpl(manifestUrl, {
      signal: createRequestSignal(signal, timeoutMs),
    });
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    if (isTimeoutError(err)) {
      throw new Error(`Timed out loading demo manifest from ${manifestUrl}`, { cause: err });
    }
    throw new Error(`Failed to fetch demo manifest from ${manifestUrl}: ${err.message}`, { cause: err });
  }

  if (!response.ok) {
    throw new Error(`Failed to load demo manifest (HTTP ${response.status}) from ${manifestUrl}`);
  }

  let manifest;
  try {
    manifest = await response.json();
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    if (isTimeoutError(err)) {
      throw new Error(`Timed out reading demo manifest from ${manifestUrl}`, { cause: err });
    }
    throw new Error(`Invalid JSON in demo manifest from ${manifestUrl}: ${err.message}`, { cause: err });
  }

  if (!manifest || !Array.isArray(manifest.demos)) {
    throw new Error(`Invalid demo manifest from ${manifestUrl}: expected a "demos" array`);
  }

  return manifest;
}

export function findDemo(manifest, demoId) {
  if (!manifest || !Array.isArray(manifest.demos) || typeof demoId !== 'string') {
    return null;
  }
  const target = demoId.trim().toLowerCase();
  if (!target) {
    return null;
  }
  return manifest.demos.find(
    demo => demo && typeof demo.id === 'string' && typeof demo.rom === 'string' && demo.id.toLowerCase() === target,
  ) ?? null;
}

export async function fetchDemoRom(
  demo,
  manifestUrl = DEFAULT_DEMO_MANIFEST_URL,
  { signal, fetchImpl = fetch, timeoutMs = kRomTimeoutMs } = {},
) {
  if (!demo || typeof demo.rom !== 'string' || demo.rom.length === 0) {
    throw new Error('Demo entry is missing a "rom" path');
  }

  const compression = demo.compression ?? null;
  if (compression !== null && compression !== 'none' && compression !== 'gzip') {
    throw new Error(`Unsupported ROM compression "${compression}" for demo "${demo.id ?? demo.rom}"`);
  }

  const romUrl = new URL(demo.rom, manifestUrl).href;

  let response;
  try {
    response = await fetchImpl(romUrl, {
      signal: createRequestSignal(signal, timeoutMs),
    });
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    if (isTimeoutError(err)) {
      throw new Error(`Timed out downloading demo ROM from ${romUrl}`, { cause: err });
    }
    throw new Error(`Failed to download demo ROM from ${romUrl}: ${err.message}`, { cause: err });
  }

  if (!response.ok) {
    throw new Error(`Failed to download demo ROM (HTTP ${response.status}) from ${romUrl}`);
  }

  let buffer;
  try {
    buffer = await response.arrayBuffer();
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    if (isTimeoutError(err)) {
      throw new Error(`Timed out downloading demo ROM from ${romUrl}`, { cause: err });
    }
    throw new Error(`Failed to read demo ROM from ${romUrl}: ${err.message}`, { cause: err });
  }
  const expectsGzip = compression === 'gzip' || demo.rom.toLowerCase().endsWith('.gz');
  if (expectsGzip && isGzipBuffer(buffer)) {
    return await decompressGzip(buffer);
  }
  return buffer;
}

export async function loadDemoById(
  demoId,
  { manifestUrl = DEFAULT_DEMO_MANIFEST_URL, signal, fetchImpl = fetch } = {},
) {
  const manifest = await fetchDemoManifest(manifestUrl, { signal, fetchImpl });
  const demo = findDemo(manifest, demoId);
  if (!demo) {
    const available = manifest.demos
      .filter(entry => entry && typeof entry.id === 'string')
      .map(entry => entry.id);
    const suffix = available.length > 0 ? ` Available demos: ${available.join(', ')}.` : '';
    throw new Error(`Unknown demo "${demoId}".${suffix}`);
  }

  const romBuffer = await fetchDemoRom(demo, manifestUrl, { signal, fetchImpl });
  return { demo, romBuffer };
}
