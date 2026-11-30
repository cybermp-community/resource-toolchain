/** Shared by the client and the server bundle. */
export const ROUND_MESSAGE = 'Night City';

/**
 * The REDscript shapes. Re-exported from the package entry so `types:emit`
 * publishes them: a project that installs the addon imports `TestReds` and
 * merges it into its own `mp.game` instead of writing the interface again.
 */
export * from './reds.js';
