import { describe, expect, it } from 'vitest';
import { readResourceList, writeResourceList } from '../src/serverToml.js';

describe('readResourceList', () => {
  it('reads a multiline array', () => {
    expect(
      readResourceList('a = 1\nresources = [\n  "final_redscripts",\n  "gamemode",\n]\n').names,
    ).toEqual(['final_redscripts', 'gamemode']);
  });

  it('reads an inline array', () => {
    expect(readResourceList('resources = ["a", "b"]\n').names).toEqual(['a', 'b']);
  });

  it('fails when resources is not an array', () => {
    expect(() => readResourceList('resources = "a"\n')).toThrowError(/serverToml\.invalid/);
  });

  it('reports the span of the array', () => {
    const text = 'a = 1\nresources = ["x", "y"]\n[core]\n';
    const list = readResourceList(text);
    expect(text.slice(list.start, list.end)).toBe('["x", "y"]');
  });

  it('ignores a closing bracket inside a quoted name', () => {
    const text = 'resources = ["a]b", "c"]\n';

    const list = readResourceList(text);

    expect(list.names).toEqual(['a]b', 'c']);
    expect(text.slice(list.start, list.end)).toBe('["a]b", "c"]');
  });

  it('ignores a closing bracket inside a comment in the array', () => {
    const text = 'resources = [\n  "a", # see [docs]\n  "b",\n]\n';

    expect(readResourceList(text).names).toEqual(['a', 'b']);
  });

  it('reads a double-quoted key', () => {
    expect(readResourceList('"resources" = ["a", "b"]\n[core]\n').names).toEqual(['a', 'b']);
  });

  it('reads a single-quoted key', () => {
    expect(readResourceList("'resources' = [\"a\"]\n").names).toEqual(['a']);
  });

  it('ignores a key nested in a multiline inline table', () => {
    const text = 'x = {\n  resources = ["nested"],\n}\nresources = ["top"]\n[core]\n';

    expect(readResourceList(text).names).toEqual(['top']);
    expect(() => readResourceList('x = {\n  resources = ["nested"],\n}\n')).toThrowError(
      /serverToml\.missing-resources/,
    );
  });

  it('fails when the key is absent', () => {
    expect(() => readResourceList('tcp_host = "0.0.0.0:2077"\n[core]\n')).toThrowError(
      /serverToml\.missing-resources/,
    );
  });

  it('fails when resources only appears after the first table', () => {
    expect(() => readResourceList('[core]\nresources = ["a"]\n')).toThrowError(
      /serverToml\.missing-resources/,
    );
  });
});

describe('writeResourceList', () => {
  it('rewrites the array and keeps comments', () => {
    const before = '# keep me\nresources = ["a"] # trailing\n[core]\nnametags = true\n';
    const after = writeResourceList(before, ['final_redscripts', 'a']);
    expect(after).toContain('# keep me');
    expect(after).toContain('# trailing');
    expect(after).toContain('"final_redscripts"');
    expect(after).toContain('[core]');
  });

  it('rewrites exactly the array span and nothing else', () => {
    const before =
      '# keep me\nresources = ["a"] # trailing\n[core]\nnametags = true\n';

    expect(writeResourceList(before, ['final_redscripts', 'a'])).toBe(
      '# keep me\nresources = [\n  "final_redscripts",\n  "a",\n] # trailing\n[core]\nnametags = true\n',
    );
  });

  it('keeps a double-quoted key and does not duplicate it', () => {
    const after = writeResourceList('"resources" = ["a"]\n[core]\n', ['a', 'b']);

    expect(after).toBe('"resources" = [\n  "a",\n  "b",\n]\n[core]\n');
    expect(after.match(/\bresources\b/g)).toHaveLength(1);
  });

  it('keeps a single-quoted key and does not duplicate it', () => {
    const after = writeResourceList("'resources' = [\"a\"]\n", ['b']);

    expect(after).toBe("'resources' = [\n  \"b\",\n]\n");
    expect(after.match(/\bresources\b/g)).toHaveLength(1);
  });

  it('inserts the key before the first table when absent', () => {
    const after = writeResourceList(
      'tcp_host = "0.0.0.0:2077"\n\n[core]\nnametags = true\n',
      ['a'],
    );
    expect(after.indexOf('resources')).toBeLessThan(after.indexOf('[core]'));
  });

  it('inserts the block verbatim before the first table', () => {
    const after = writeResourceList(
      'tcp_host = "0.0.0.0:2077"\n\n[core]\nnametags = true\n',
      ['a'],
    );

    expect(after).toBe(
      'tcp_host = "0.0.0.0:2077"\n\nresources = [\n  "a",\n]\n\n[core]\nnametags = true\n',
    );
  });

  it('keeps a comment attached to the first table', () => {
    const after = writeResourceList('# server core\n[core]\nnametags = true\n', ['a']);

    expect(after.startsWith('resources = [\n  "a",\n]\n\n')).toBe(true);
    expect(after).toContain('# server core\n[core]');
  });

  it('appends the key when the file has no table', () => {
    const after = writeResourceList('tcp_host = "0.0.0.0:2077"\n', ['a']);

    expect(after).toBe('tcp_host = "0.0.0.0:2077"\n\nresources = [\n  "a",\n]\n');
  });

  it('writes an empty list as an inline empty array', () => {
    expect(writeResourceList('resources = ["a"]\n', [])).toBe('resources = []\n');
  });

  it('produces byte-identical output on a second pass', () => {
    const once = writeResourceList('# keep\nresources = ["a"]\n[core]\n', ['a', 'b']);

    expect(writeResourceList(once, ['a', 'b'])).toBe(once);
  });

  it('round-trips a name that contains a closing bracket', () => {
    const after = writeResourceList('resources = ["a]b"]\n', ['a]b', 'c']);

    expect(readResourceList(after).names).toEqual(['a]b', 'c']);
    expect(after).toContain('"a]b"');
  });

  it('preserves CRLF line endings', () => {
    const before = '# keep\r\nresources = ["a"]\r\n[core]\r\nnametags = true\r\n';

    const after = writeResourceList(before, ['a', 'b']);

    expect(after).toBe(
      '# keep\r\nresources = [\r\n  "a",\r\n  "b",\r\n]\r\n[core]\r\nnametags = true\r\n',
    );
    expect(readResourceList(after).names).toEqual(['a', 'b']);
    expect(after.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('inserts CRLF lines when the key is absent from a CRLF file', () => {
    const before = 'tcp_host = "0.0.0.0:2077"\r\n\r\n[core]\r\nnametags = true\r\n';

    const after = writeResourceList(before, ['a']);

    expect(after).toBe(
      'tcp_host = "0.0.0.0:2077"\r\n\r\nresources = [\r\n  "a",\r\n]\r\n\r\n[core]\r\nnametags = true\r\n',
    );
    expect(after.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('fails when resources is not an array', () => {
    expect(() => writeResourceList('resources = "a"\n', ['b'])).toThrowError(/serverToml\.invalid/);
  });
});
