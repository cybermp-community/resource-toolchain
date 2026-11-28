import { createHash, randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BuilderError } from '../src/errors.js';
import { resolveCompiler } from '../src/redscripts/compiler.js';
// The table is internal to the package (not re-exported from the entry point):
// this import is the single seam that lets a generated fixture stand in for the
// published artifact.
import { COMPILERS } from '../src/redscripts/compilers.js';

let tempRoot: string;
let WORK: string;
let WORK2: string;
let WORK3: string;
let WORK4: string;
let WORK5: string;
let SERVER_URL: string;
let BAD_URL: string;

let server: Server;
let downloads = 0;
let savedOverride: string | undefined;

/**
 * The fixture "compiler": generated in-flight and hashed from those exact
 * bytes, so no binary is committed and the table can be pointed at it.
 */
const FIXTURE = Buffer.concat([
  Buffer.from('#!/bin/sh\n# redscript-cli fixture\n'),
  randomBytes(2048),
]);
const FIXTURE_SHA = sha256(FIXTURE);
const TAMPERED = Buffer.from('#!/bin/sh\n# not the compiler\n');

/**
 * Path of the fixture asset under the version tag, as the module requests it:
 * the upstream release for Windows, this repository's `redscript-v<version>`
 * release for Linux.
 */
const ASSET = 'redscript-v0.5.31/redscript-cli-linux-x64';

/** Cache path the module must use for `workDir`. */
function cachePath(workDir: string): string {
  return join(workDir, 'redscript-cli', '0.5.31', 'linux', 'redscript-cli');
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'cybermp-compiler-'));
  WORK = join(tempRoot, 'work');
  WORK2 = join(tempRoot, 'work2');
  WORK3 = join(tempRoot, 'work3');
  WORK4 = join(tempRoot, 'work4');
  WORK5 = join(tempRoot, 'work5');

  server = createServer(handleRequest);
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  const { port } = server.address() as AddressInfo;
  SERVER_URL = `http://127.0.0.1:${port}`;
  BAD_URL = `${SERVER_URL}/bad`;

  // The published table pins the real artifact hashes; a fixture only matches
  // when the declared hash is the fixture's own, so point the table at it.
  const linux = COMPILERS['0.5.31']?.linux;
  if (linux === undefined) throw new Error('the compiler table has no 0.5.31 linux entry');
  linux.sha256 = FIXTURE_SHA;

  savedOverride = process.env.CYBERMP_REDSCRIPT_COMPILER;
  delete process.env.CYBERMP_REDSCRIPT_COMPILER;
});

afterEach(() => {
  delete process.env.CYBERMP_REDSCRIPT_COMPILER;
});

afterAll(async () => {
  if (savedOverride === undefined) delete process.env.CYBERMP_REDSCRIPT_COMPILER;
  else process.env.CYBERMP_REDSCRIPT_COMPILER = savedOverride;
  await new Promise<void>((done) => server.close(() => done()));
  await rm(tempRoot, { recursive: true, force: true });
});

describe('resolveCompiler', () => {
  it('uses the env override without downloading', async () => {
    const before = downloads;
    process.env.CYBERMP_REDSCRIPT_COMPILER = '/tmp/fake-cli';
    await expect(
      resolveCompiler({ workDir: WORK, version: '0.5.31', platform: 'linux' }),
    ).resolves.toBe('/tmp/fake-cli');
    expect(downloads).toBe(before);
  });

  it('downloads, verifies sha256 and caches', async () => {
    const path = await resolveCompiler({
      workDir: WORK,
      version: '0.5.31',
      platform: 'linux',
      downloadBase: SERVER_URL,
    });
    expect(existsSync(path)).toBe(true);
    expect(path).toBe(join(WORK, 'redscript-cli', '0.5.31', 'linux', 'redscript-cli'));
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o755);

    const again = await resolveCompiler({
      workDir: WORK,
      version: '0.5.31',
      platform: 'linux',
      downloadBase: SERVER_URL,
    });
    expect(again).toBe(path);
    expect(downloads).toBe(1);
  });

  it('rejects a hash mismatch', async () => {
    await expect(
      resolveCompiler({
        workDir: WORK2,
        version: '0.5.31',
        platform: 'linux',
        downloadBase: BAD_URL,
      }),
    ).rejects.toThrowError(/compiler\.integrity.*CYBERMP_REDSCRIPT_COMPILER/);
    // Nothing may be cached from bytes that failed verification.
    expect(existsSync(cachePath(WORK2))).toBe(false);
  });

  it('reports an unsupported platform instead of guessing', async () => {
    await expect(
      resolveCompiler({ workDir: WORK3, version: '0.5.31', platform: 'darwin' as never }),
    ).rejects.toThrowError(/compiler\.unsupported-platform/);
  });

  it('reports an unpinned version instead of guessing', async () => {
    const before = downloads;
    await expect(
      resolveCompiler({ workDir: WORK3, version: '9.9.9', platform: 'linux' }),
    ).rejects.toThrowError(/compiler\.unsupported-version.*CYBERMP_REDSCRIPT_COMPILER/);
    expect(downloads).toBe(before);
  });

  it('refuses a cached binary that no longer matches the pin', async () => {
    const cached = await resolveCompiler({
      workDir: WORK4,
      version: '0.5.31',
      platform: 'linux',
      downloadBase: SERVER_URL,
    });
    expect(cached).toBe(cachePath(WORK4));

    await writeFile(cached, TAMPERED);
    const before = downloads;
    const error: unknown = await resolveCompiler({
      workDir: WORK4,
      version: '0.5.31',
      platform: 'linux',
      downloadBase: SERVER_URL,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BuilderError);
    expect(messageOf(error)).toMatch(/compiler\.integrity/);
    // The message names the file to inspect …
    expect(messageOf(error)).toContain(cached);
    // … and the cache is never silently repaired by a fresh download.
    expect(downloads).toBe(before);
  });

  it('says the build may be unpublished when the asset is missing', async () => {
    const error: unknown = await resolveCompiler({
      workDir: WORK5,
      version: '0.5.31',
      platform: 'linux',
      downloadBase: `${SERVER_URL}/mirror-without-assets`,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BuilderError);
    expect(messageOf(error)).toMatch(/compiler\.download.*status 404/);
    expect(messageOf(error)).toContain('may not be published yet');
    expect(messageOf(error)).toContain('CYBERMP_REDSCRIPT_COMPILER');
  });
});

/** Minimal toolchain host: the fixture binary, a tampered copy, and its hashes. */
function handleRequest(request: IncomingMessage, response: ServerResponse): void {
  const url = request.url ?? '/';

  if (url === '/compilers.json') {
    sendJson(response, {
      '0.5.31': { linux: { file: 'redscript-cli-linux-x64', sha256: FIXTURE_SHA } },
    });
    return;
  }
  if (url === `/bad/${ASSET}`) {
    sendBytes(response, TAMPERED);
    return;
  }
  if (url === `/${ASSET}`) {
    downloads += 1;
    sendBytes(response, FIXTURE);
    return;
  }

  sendJson(response, { message: 'Not Found' }, 404);
}

function sendBytes(response: ServerResponse, bytes: Buffer, status = 200): void {
  response.writeHead(status, {
    'content-type': 'application/octet-stream',
    'content-length': bytes.length,
  });
  response.end(bytes);
}

function sendJson(response: ServerResponse, body: unknown, status = 200): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  response.end(text);
}
