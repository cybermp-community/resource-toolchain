import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { listPackedFiles } from '../src/pack.js';

const PACK_DIR = fileURLToPath(new URL('./fixtures/addon-pack', import.meta.url));

describe('listPackedFiles', () => {
  it('lists files npm would publish', async () => {
    const files = await listPackedFiles(PACK_DIR);
    expect(files).toContain('resource.toml');
    expect(files).toContain('client.js');
    expect(files).not.toContain('src/secret.ts');
  });
});
