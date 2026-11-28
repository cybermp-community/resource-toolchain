/**
 * Pinned compiler artifacts — internal to the package.
 *
 * The digest pin is the security boundary for the downloaded binary, so this
 * module is deliberately not re-exported from the package entry point:
 * `resolveCompiler` is the only public way to reach it. Keeping the table in
 * its own module also leaves exactly one seam for the tests, which point the
 * entry at a binary they generate in-flight instead of committing one.
 */

/** Platforms with a pinned compiler binary. Other values are an error. */
export type CompilerPlatform = 'win' | 'linux';

/** One published compiler binary: its release asset name and pinned digest. */
export interface CompilerArtifact {
  /** Asset name under the `v<version>` release tag. */
  file: string;
  /** sha256 of the published bytes, lowercase hex. */
  sha256: string;
}

/**
 * Pinned compiler artifacts by version and platform.
 *
 * `0.5.31` Linux is a from-source build
 * (`cargo build --release -p redscript-cli` at tag `v0.5.31`, commit
 * `e419382`), published as a toolchain release asset; `0.5.31` Windows is the
 * upstream `redscript-cli.exe`. Both digests are the sha256 of the artifact
 * bytes as published.
 */
export const COMPILERS: Record<string, Partial<Record<CompilerPlatform, CompilerArtifact>>> = {
  '0.5.31': {
    win: {
      file: 'redscript-cli.exe',
      sha256: 'cdcbed2e0c943322bbcbbac4a9c62ef29adc5620e4b0934f0d2a31a8282b5b62',
    },
    linux: {
      file: 'redscript-cli-linux-x64',
      sha256: 'abe7848233eb1701f92355813ffd00c11032b149ab70d94d29befe67d616f07a',
    },
  },
};

/** Upstream releases, which ship the Windows binary. */
export const UPSTREAM_RELEASE_BASE = 'https://github.com/jac3km4/redscript/releases/download';

/** Toolchain releases, which carry the from-source Linux build. */
export const TOOLCHAIN_RELEASE_BASE =
  'https://github.com/cybermp-community/resource-toolchain/releases/download';

/**
 * Tag prefix for a compiler release in this repository.
 *
 * The package releases tag `v<version>` with their own numbering, so the
 * compiler artifacts live behind `redscript-v<upstream version>` and a package
 * release can never shadow them.
 */
export const TOOLCHAIN_TAG_PREFIX = 'redscript-v';
