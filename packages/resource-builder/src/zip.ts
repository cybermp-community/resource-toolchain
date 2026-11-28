/**
 * Zip-entry screening shared by the toolchain's two archive consumers.
 *
 * `server/download.ts` unpacks server builds and `addons/sources/release.ts`
 * unpacks addon archives. Both accept plain files and directories only, and
 * both refuse a symbolic link entry by its unix mode — a link can point outside
 * the tree that is being unpacked. Keeping the one mode test here means the two
 * screens cannot drift apart again.
 */
import type AdmZip from 'adm-zip';

/**
 * True when the entry's unix mode marks it as a symbolic link.
 *
 * `attr` packs the unix mode into its high 16 bits; the file-type field is the
 * four octal digits at `0o170000`. A link entry is refused by both screens, not
 * extracted, because its target is resolved on the host after unpacking.
 */
export function isSymlinkEntry(entry: AdmZip.IZipEntry): boolean {
  const mode = (entry.header.attr >>> 16) & 0o170000;
  return mode === 0o120000;
}
