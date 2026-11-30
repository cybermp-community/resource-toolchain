import type { MpServer } from '__SERVER_TYPES_PACKAGE__';

/**
 * Realm typing: the server side of `mp`.
 *
 * The client declares `MpClient` with the game natives, the server declares
 * `MpServer`. They share nothing on purpose: a server program must not see a
 * client-only member, and each realm pins its own type package.
 */
declare global {
  const mp: MpServer;
}
