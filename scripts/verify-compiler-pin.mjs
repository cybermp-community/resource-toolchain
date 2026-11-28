#!/usr/bin/env node
/**
 * Verify the compiler pins against the bytes that are actually published.
 *
 * The builder refuses a download whose sha256 differs from the pin in
 * `packages/resource-builder/src/redscripts/compilers.ts`. Nothing else checks
 * that the pin is the digest of the published asset: a re-published binary, a
 * re-uploaded release or a typo leaves the toolchain downloading something it
 * will reject at the user's machine. This script downloads every pinned asset
 * and compares, so CI fails on the same machine that would.
 *
 * The table is read out of the source rather than imported: it is deliberately
 * not part of the package's public API, and building the package first just to
 * reach an internal module would couple this gate to the build.
 *
 * Usage: node scripts/verify-compiler-pin.mjs [--platform=win|linux] [--offline]
 *   --offline   skip the network checks and only report what is pinned
 * Environment: GH_TOKEN or GITHUB_TOKEN authorizes downloads from a private
 * repository; the upstream public release needs no token.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const TABLE = 'packages/resource-builder/src/redscripts/compilers.ts';

const args = process.argv.slice(2);
const offline = args.includes('--offline');
const only = args.find((arg) => arg.startsWith('--platform='))?.slice('--platform='.length);

/** Read a single-quoted or template literal value after `marker`. */
function literal(source, marker) {
  const index = source.indexOf(marker);
  if (index === -1) throw new Error(`cannot find \`${marker}\` in ${TABLE}`);
  const rest = source.slice(index + marker.length);
  const match = rest.match(/^[\s=]*\n?\s*['"`]([^'"`]+)['"`]/);
  if (match === null) throw new Error(`no string literal after \`${marker}\` in ${TABLE}`);
  return match[1];
}

/** Every `version → platform → { file, sha256 }` entry in the table. */
function readPins(source) {
  const versions = source.slice(source.indexOf('export const COMPILERS'));
  const pins = [];
  const versionRe = /'(\d+\.\d+\.\d+)':\s*\{([\s\S]*?)\n  \},/g;
  for (const versionMatch of versions.matchAll(versionRe)) {
    const [, version, body] = versionMatch;
    const platformRe = /(win|linux):\s*\{\s*file:\s*'([^']+)',\s*sha256:\s*'([0-9a-f]{64})'/g;
    for (const platformMatch of body.matchAll(platformRe)) {
      pins.push({
        version,
        platform: platformMatch[1],
        file: platformMatch[2],
        sha256: platformMatch[3],
      });
    }
  }
  if (pins.length === 0) throw new Error(`no pins found in ${TABLE}`);
  return pins;
}

function urlFor(pin, upstreamBase, toolchainBase, tagPrefix) {
  const base = pin.platform === 'win' ? upstreamBase : toolchainBase;
  const tag = pin.platform === 'win' ? `v${pin.version}` : `${tagPrefix}${pin.version}`;
  return `${base.replace(/\/+$/, '')}/${tag}/${pin.file}`;
}

/**
 * Download one release asset.
 *
 * The public browser URL works without credentials once the repository is
 * public. While it is private — and for any future private mirror — the same
 * bytes come from the API: resolve the tag to its asset id, then ask for the
 * octet stream. `Accept: application/octet-stream` is what turns the JSON
 * metadata endpoint into the file itself.
 */
async function download(url, token) {
  const direct = await fetch(url, {
    headers: token === '' ? {} : { authorization: `Bearer ${token}` },
  });
  if (direct.ok) return { ok: true, bytes: Buffer.from(await direct.arrayBuffer()) };
  if (direct.status !== 404 || token === '') {
    return { ok: false, detail: `${direct.status} from ${url}` };
  }

  const match = url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\/(.+)$/);
  if (match === null) return { ok: false, detail: `${direct.status} from ${url}` };
  const [, repo, tag, asset] = match;

  const api = (path) =>
    fetch(`https://api.github.com/repos/${repo}/${path}`, {
      headers: {
        authorization: `token ${token}`,
        accept: 'application/vnd.github+json',
      },
    });

  const release = await api(`releases/tags/${encodeURIComponent(tag)}`);
  if (!release.ok) {
    return { ok: false, detail: `${release.status} resolving ${repo}@${tag} through the API` };
  }
  const { assets = [] } = await release.json();
  const found = assets.find((entry) => entry.name === asset);
  if (found === undefined) {
    return { ok: false, detail: `${asset} is not attached to ${repo}@${tag}` };
  }

  const bytes = await fetch(found.url, {
    headers: { authorization: `token ${token}`, accept: 'application/octet-stream' },
  });
  if (!bytes.ok) return { ok: false, detail: `${bytes.status} downloading ${asset} through the API` };
  return { ok: true, bytes: Buffer.from(await bytes.arrayBuffer()) };
}

const source = readFileSync(TABLE, 'utf8');
const upstreamBase = literal(source, 'UPSTREAM_RELEASE_BASE =');
const toolchainBase = literal(source, 'TOOLCHAIN_RELEASE_BASE =');
const tagPrefix = literal(source, 'TOOLCHAIN_TAG_PREFIX =');
const pins = readPins(source).filter((pin) => only === undefined || pin.platform === only);

if (pins.length === 0) {
  console.error(`verify-compiler-pin: no pins for \`${only}\``);
  process.exit(1);
}

const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '';
let failures = 0;

for (const pin of pins) {
  const url = urlFor(pin, upstreamBase, toolchainBase, tagPrefix);
  if (offline) {
    console.log(`pinned ${pin.platform}/${pin.version}: ${pin.sha256} (not checked, --offline)`);
    continue;
  }

  const result = await download(url, token);
  if (!result.ok) {
    console.error(`FAIL ${pin.platform}/${pin.version}: ${result.detail}`);
    failures += 1;
    continue;
  }

  const { bytes } = result;
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== pin.sha256) {
    console.error(
      `FAIL ${pin.platform}/${pin.version}: published ${actual} but ${TABLE} pins ${pin.sha256}`,
    );
    failures += 1;
    continue;
  }
  console.log(`ok ${pin.platform}/${pin.version}: ${pin.sha256} (${bytes.length} bytes)`);
}

process.exit(failures === 0 ? 0 : 1);
