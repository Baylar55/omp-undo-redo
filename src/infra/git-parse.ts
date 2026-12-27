export type RefSpec = { ref: string; expectedHash: string };

/** Parses `for-each-ref --format=%(refname)%00%(objectname)` output. Null when
 *  a line does not hold exactly one NUL: a malformed listing must never be
 *  mistaken for "no refs are present". */
export function parseRefLines(stdout: string): RefSpec[] | null {
  const refs: RefSpec[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const separator = line.indexOf("\0");
    if (separator < 0 || line.indexOf("\0", separator + 1) >= 0) return null;
    refs.push({ ref: line.slice(0, separator), expectedHash: line.slice(separator + 1) });
  }
  return refs;
}

/** One `diff-tree -r --no-renames` record. */
export interface TreeChange {
  sourceMode: string;
  targetMode: string;
  sourceSha: string;
  targetSha: string;
  status: string;
  path: string;
}

/** Parses `diff-tree -r -z --no-renames` output, raw records of
 *  ":<srcmode> <dstmode> <srcsha> <dstsha> <status>\0<path>\0". */
export function parseTreeChanges(stdout: string): TreeChange[] {
  const fields = stdout.split("\0");
  const changes: TreeChange[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [sourceMode, targetMode, sourceSha, targetSha, status] = fields[index]
      .slice(1)
      .split(" ");
    changes.push({ sourceMode, targetMode, sourceSha, targetSha, status, path: fields[index + 1] });
  }
  return changes;
}
