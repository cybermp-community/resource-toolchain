/**
 * `download` and `run`: the CyberMP server binaries.
 *
 * The release is served by a local HTTP server that mimics the two URLs the
 * commands use — the GitHub-shaped release API and the asset path — so the
 * suite never touches the network. Archives are real zips built with adm-zip.
 *
 * `run` is exercised with a small shell script standing in for the server
 * binary: what matters is the argument list, the environment and the forwarded
 * output, not what the real binary does.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import AdmZip from 'adm-zip';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { downloadServer, VERSION_MARKER } from '../src/server/download.js';
import { runServer } from '../src/server/run.js';
import { writeFakeBinary } from './fixtures/fakeBinary.js';

/** The release tag the fake server publishes. */
const TAG = 'v4.0.5-beta.2';

/** Tags whose archives carry one hostile entry each, for the entry screen. */
const TRAVERSAL_TAG = 'v3.0.0';
const ABSOLUTE_TAG = 'v3.0.1';
const SYMLINK_TAG = 'v3.0.2';

/** A tag served as a chunked response, without a `content-length` header. */
const CHUNKED_TAG = 'v4.0.6';

/** Zip external-attribute value marking an entry as a symbolic link. */
const SYMLINK_MODE = (0o120777 << 16) >>> 0;

/** Stands in for the real server binary: echoes argv and the run mode. */
const SERVER_SCRIPT = `process.stdout.write('args: ' + process.argv.slice(2).join(' ') + '\\n');
process.stdout.write('NODE_ENV=' + process.env.NODE_ENV + '\\n');
`;

let http: Server;
let serverUrl: string;
/** Every path the fake server was asked for, in order. */
const requested: string[] = [];
const created: string[] = [];

/** Write `files` under `dir`, creating parent directories. */
function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

/** A `.zip` holding `files`, as the release would ship it. */
async function zipOf(files: Record<string, string>): Promise<Buffer> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-server-zip-')));
  created.push(dir);
  writeFiles(dir, files);
  const archive = new AdmZip();
  archive.addLocalFolder(dir);
  return archive.toBufferPromise();
}

/** A throwaway directory, removed at the end of the suite. */
function scratch(label: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `cybermp-server-${label}-`)));
  created.push(dir);
  return dir;
}

/**
 * A `.zip` whose entry names are written verbatim.
 *
 * `addFile` normalises names (`../evil` becomes `evil`), so each entry is added
 * under a harmless placeholder and renamed afterwards — the only way to build
 * the hostile archives the entry screen must refuse.
 */
async function rawZipOf(
  entries: Array<{ name: string; content: string; mode?: number }>,
): Promise<Buffer> {
  const archive = new AdmZip();
  entries.forEach((entry, index) => {
    const placeholder = `entry-${index}`;
    archive.addFile(placeholder, Buffer.from(entry.content));
    const added = archive.getEntry(placeholder);
    if (added === null || added === undefined) {
      throw new Error(`zip entry ${placeholder} was not added`);
    }
    added.entryName = entry.name;
    if (entry.mode !== undefined) added.header.attr = entry.mode;
  });
  return archive.toBufferPromise();
}

function send(response: ServerResponse, body: Buffer): void {
  response.writeHead(200, {
    'content-type': 'application/zip',
    'content-length': String(body.length),
  });
  response.end(body);
}

/**
 * Serve `body` chunked, with no `content-length`: the length check then has
 * nothing to compare and the successful unpack is the only integrity signal.
 */
function sendChunked(response: ServerResponse, body: Buffer): void {
  response.writeHead(200, { 'content-type': 'application/zip' });
  const half = Math.floor(body.length / 2);
  response.write(body.subarray(0, half));
  response.end(body.subarray(half));
}

function json(response: ServerResponse, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(200, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(text)),
  });
  response.end(text);
}

beforeAll(async () => {
  const archives = {
    linux: await zipOf({
      'cybermp-server': SERVER_SCRIPT,
      'data/cybermp_core/files/final.redscripts': 'REDS',
    }),
    win: await zipOf({ 'cybermp-server.exe': 'MZ' }),
    traversal: await rawZipOf([{ name: '../evil.txt', content: 'x' }]),
    absolute: await rawZipOf([{ name: '/etc/evil.txt', content: 'x' }]),
    symlink: await rawZipOf([{ name: 'link', content: '/etc/passwd', mode: SYMLINK_MODE }]),
  };

  http = createServer((request, response) => {
    const path = request.url ?? '/';
    requested.push(path);

    if (path === '/repos/Cyber-MP/CyberMP-Server-Releases/releases/latest') {
      json(response, { tag_name: TAG });
      return;
    }
    if (path === `/${TAG}/cybermp-server-linux-build-${TAG}.zip`) {
      send(response, archives.linux);
      return;
    }
    if (path === `/${TAG}/cybermp-server-win64-build-${TAG}.zip`) {
      send(response, archives.win);
      return;
    }
    if (path === `/${TRAVERSAL_TAG}/cybermp-server-linux-build-${TRAVERSAL_TAG}.zip`) {
      send(response, archives.traversal);
      return;
    }
    if (path === `/${ABSOLUTE_TAG}/cybermp-server-linux-build-${ABSOLUTE_TAG}.zip`) {
      send(response, archives.absolute);
      return;
    }
    if (path === `/${SYMLINK_TAG}/cybermp-server-linux-build-${SYMLINK_TAG}.zip`) {
      send(response, archives.symlink);
      return;
    }
    if (path === `/${CHUNKED_TAG}/cybermp-server-linux-build-${CHUNKED_TAG}.zip`) {
      sendChunked(response, archives.linux);
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
  });

  await new Promise<void>((done, fail) => {
    http.once('error', fail);
    http.listen(0, '127.0.0.1', done);
  });
  const { port } = http.address() as AddressInfo;
  serverUrl = `http://127.0.0.1:${port}`;
});

afterEach(() => {
  delete process.env.CYBERMP_VERSION;
  delete process.env.CYBERMP_DOWNLOAD_BASE;
});

afterAll(async () => {
  await new Promise<void>((done) => http.close(() => done()));
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('downloadServer', () => {
  it('downloads the requested platform only', async () => {
    const WORK = scratch('linux-only');
    await downloadServer({ workDir: WORK, version: TAG, platforms: ['linux'], base: serverUrl });
    expect(existsSync(join(WORK, 'mp/linux/.cybermp-version'))).toBe(true);
    expect(existsSync(join(WORK, 'mp/win'))).toBe(false);
  });

  it('writes the resolved tag into the marker', async () => {
    const WORK = scratch('marker');
    await downloadServer({ workDir: WORK, version: TAG, platforms: ['linux'], base: serverUrl });
    expect(readFileSync(join(WORK, 'mp/linux', VERSION_MARKER), 'utf8').trim()).toBe(TAG);
  });

  // Windows has no executable bit: `chmod` only toggles the read-only flag, so
  // a mode assertion there would test nothing.
  it.skipIf(process.platform === 'win32')('sets the executable bit on linux', async () => {
    const WORK2 = scratch('exec');
    await downloadServer({ workDir: WORK2, version: TAG, platforms: ['linux'], base: serverUrl });
    expect(statSync(join(WORK2, 'mp/linux/cybermp-server')).mode & 0o111).not.toBe(0);
  });

  it('picks the asset by the requested platform, not the host', async () => {
    const WORK = scratch('win');
    requested.length = 0;
    await downloadServer({ workDir: WORK, version: TAG, platforms: ['win'], base: serverUrl });
    expect(existsSync(join(WORK, 'mp/win/cybermp-server.exe'))).toBe(true);
    expect(requested).toContain(`/${TAG}/cybermp-server-win64-build-${TAG}.zip`);
  });

  it('pins the version from CYBERMP_VERSION', async () => {
    const WORK = scratch('env');
    process.env.CYBERMP_VERSION = TAG;
    await downloadServer({ workDir: WORK, platforms: ['linux'], base: serverUrl });
    expect(readFileSync(join(WORK, 'mp/linux', VERSION_MARKER), 'utf8').trim()).toBe(TAG);
  });

  it('takes the download root from CYBERMP_DOWNLOAD_BASE without a base', async () => {
    const WORK = scratch('env-base');
    process.env.CYBERMP_DOWNLOAD_BASE = serverUrl;
    await downloadServer({ workDir: WORK, version: TAG, platforms: ['linux'] });
    expect(readFileSync(join(WORK, 'mp/linux', VERSION_MARKER), 'utf8').trim()).toBe(TAG);
  });

  it('resolves latest through the release API', async () => {
    const WORK = scratch('latest');
    requested.length = 0;
    await downloadServer({
      workDir: WORK,
      platforms: ['linux'],
      base: serverUrl,
      apiBase: serverUrl,
    });
    expect(readFileSync(join(WORK, 'mp/linux', VERSION_MARKER), 'utf8').trim()).toBe(TAG);
    expect(requested).toContain('/repos/Cyber-MP/CyberMP-Server-Releases/releases/latest');
  });

  it('leaves no half-unpacked tree when the download fails', async () => {
    const WORK = scratch('failed');
    const error = await downloadServer({
      workDir: WORK,
      version: 'v0.0.1',
      platforms: ['linux'],
      base: serverUrl,
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: 'server.download' });
    expect(existsSync(join(WORK, 'mp/linux'))).toBe(false);
    expect(readdirSync(join(WORK, 'mp'))).toEqual([]);
  });

  it('replaces an installed build without keeping the previous tree', async () => {
    const WORK = scratch('replace');
    await downloadServer({ workDir: WORK, version: TAG, platforms: ['linux'], base: serverUrl });
    await downloadServer({ workDir: WORK, version: TAG, platforms: ['linux'], base: serverUrl });

    expect(readFileSync(join(WORK, 'mp/linux', VERSION_MARKER), 'utf8').trim()).toBe(TAG);
    expect(readdirSync(join(WORK, 'mp'))).toEqual(['linux']);
  });

  it('sweeps the trees a crashed run left beside the install', async () => {
    const WORK = scratch('stale');
    mkdirSync(join(WORK, 'mp/.previous-crashed'), { recursive: true });
    writeFileSync(join(WORK, 'mp/.previous-crashed/cybermp-server'), 'old');
    mkdirSync(join(WORK, 'mp/.linux-abandoned'), { recursive: true });
    writeFileSync(join(WORK, 'mp/.linux-abandoned/partial'), 'x');
    // Only the shapes this module creates are swept; anything else stays.
    writeFileSync(join(WORK, 'mp/.keep'), 'mine');

    await downloadServer({ workDir: WORK, version: TAG, platforms: ['linux'], base: serverUrl });

    expect(readdirSync(join(WORK, 'mp')).sort()).toEqual(['.keep', 'linux']);
    expect(existsSync(join(WORK, 'mp/linux/cybermp-server'))).toBe(true);
    expect(readdirSync(join(WORK, 'mp/linux')).sort()).toEqual(
      ['.cybermp-version', 'cybermp-server', 'data'].sort(),
    );
  });

  describe('hostile archive entries', () => {
    const cases: Array<[string, string, RegExp]> = [
      ['a `..` entry', TRAVERSAL_TAG, /escapes the build directory/],
      ['an absolute entry', ABSOLUTE_TAG, /absolute path/],
      ['a symlink entry', SYMLINK_TAG, /symlink/],
    ];

    for (const [label, tag, reason] of cases) {
      it(`refuses ${label} and leaves mp/ untouched`, async () => {
        const WORK = scratch('rejected');
        const error = await downloadServer({
          workDir: WORK,
          version: tag,
          platforms: ['linux'],
          base: serverUrl,
        }).catch((caught: unknown) => caught);

        expect(error).toMatchObject({
          code: 'server.extract',
          message: expect.stringMatching(reason),
        });
        expect(existsSync(join(WORK, 'mp/linux'))).toBe(false);
        expect(readdirSync(join(WORK, 'mp'))).toEqual([]);
      });
    }
  });

  it('accepts a build whose host declares no content-length', async () => {
    const WORK = scratch('chunked');
    // A chunked response has no length to compare; the successful unpack is the
    // only integrity signal left, which is exactly what the contract allows.
    await downloadServer({
      workDir: WORK,
      version: CHUNKED_TAG,
      platforms: ['linux'],
      base: serverUrl,
    });

    expect(readFileSync(join(WORK, 'mp/linux', VERSION_MARKER), 'utf8').trim()).toBe(CHUNKED_TAG);
  });
});

describe('runServer', () => {
  // `run` resolves the exact name a release ships for the platform, and the
  // stand-in is a POSIX program: Windows cannot execute it, so the argument and
  // environment forwarding can only be observed on a POSIX host.
  it.skipIf(process.platform === 'win32')(
    'passes -rdir and NODE_ENV to the server process',
    async () => {
      const ROOT = scratch('project');
      const RES = scratch('resources');
      const WORK3 = scratch('run');
      writeFakeBinary(join(WORK3, 'mp/linux'), 'cybermp-server', SERVER_SCRIPT);

      const out = await runServer({
        root: ROOT,
        workDir: WORK3,
        resourcesDir: RES,
        prod: true,
        platform: 'linux',
      });
      expect(out).toContain('-rdir=' + RES);
      expect(out).toContain('NODE_ENV=production');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'runs in development unless --prod is given',
    async () => {
      const ROOT = scratch('project-dev');
      const RES = scratch('resources-dev');
      const WORK = scratch('run-dev');
      writeFakeBinary(join(WORK, 'mp/linux'), 'cybermp-server', SERVER_SCRIPT);

      const out = await runServer({
        root: ROOT,
        workDir: WORK,
        resourcesDir: RES,
        platform: 'linux',
      });
      expect(out).toContain('NODE_ENV=development');
    },
  );

  it('fails with a download hint when the binary is missing', async () => {
    const ROOT = scratch('project-empty');
    const RES = scratch('resources-empty');
    const EMPTY = scratch('empty');
    await expect(runServer({ root: ROOT, workDir: EMPTY, resourcesDir: RES })).rejects.toThrowError(
      /server\.binary-missing.*cybermp download/,
    );
  });
});
