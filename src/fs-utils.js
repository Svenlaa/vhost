import { stat } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';

export async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export function isInsideDirectory(candidate, baseDir, { allowSame = true } = {}) {
  const rel = relative(resolve(baseDir), resolve(candidate));
  if (rel === '') {
    return allowSame;
  }
  return rel.split(sep)[0] !== '..' && !rel.startsWith('..');
}
