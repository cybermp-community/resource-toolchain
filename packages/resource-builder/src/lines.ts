/**
 * Split a child stream into whole lines before handing them to a writer.
 *
 * Chunks are arbitrary: a command can write half a line, then the rest with the
 * next chunk. Forwarding each chunk verbatim would leave a diagnostic glued to
 * a progress frame (or two lines merged); buffering here keeps every forwarded
 * line whole. `flush` emits a final partial line, which is common for a prompt
 * or a warning written without a trailing newline.
 */
export function lineWriter(write: (line: string) => void): {
  write(chunk: string): void;
  flush(): void;
} {
  let partial = '';
  return {
    write(chunk) {
      partial += chunk;
      let newline = partial.indexOf('\n');
      while (newline >= 0) {
        const line = stripCarriageReturn(partial.slice(0, newline));
        partial = partial.slice(newline + 1);
        write(line);
        newline = partial.indexOf('\n');
      }
    },
    flush() {
      if (partial === '') return;
      const line = stripCarriageReturn(partial);
      partial = '';
      write(line);
    },
  };
}

function stripCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}
