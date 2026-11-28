import { describe, expect, it } from 'vitest';
import * as addon from '../src/index.js';

describe('package entry', () => {
  it('is importable', () => {
    expect(addon).toBeTypeOf('object');
  });
});
