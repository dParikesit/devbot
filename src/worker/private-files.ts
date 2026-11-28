import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function readPrivate(file: string, limit: number): string | null {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) {
      throw new Error('unsafe service data file');
    }
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

export function writePrivate(file: string, value: string | null): void {
  if (value === null) {
    try { unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  } else {
    const tmp = `${file}.${randomUUID()}.tmp`;
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      try { writeFileSync(fd, value); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, file);
    } finally {
      try { unlinkSync(tmp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
  syncPrivateDirectory(path.dirname(file));
}

export function syncPrivateDirectory(directory: string, flags = 0) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | flags);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
