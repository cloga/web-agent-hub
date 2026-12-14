import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_READ_BYTES = 64 * 1024;
const blockedComponent = /^(?:\.(?:git|env|ssh|aws|azure|gnupg|copilot|dsh)(?:\.|$)|(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$))/i;
const denied = () => new Error('Path is unavailable within the authorized read scope.');

function relativePath(value) {
  if (value === '.') return '.';
  if (typeof value !== 'string' || value.length > 512) throw denied();
  const parts = value.split(/[\\/]/);
  if (parts.some((part) => !part || /^[ .]+$|[ .]$|[<>:"|?*\x00-\x1f]/.test(part) || blockedComponent.test(part))) {
    throw denied();
  }
  return parts.join(path.sep);
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function sameFile(a, b) {
  return a.ino === b.ino && a.dev === b.dev;
}

async function nestedRepository(directory) {
  try {
    await fs.lstat(path.join(directory, '.git'));
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

export async function createAskReadScope(workspace, paths, otherWorkspaces = [], signal) {
  try {
    const root = path.resolve(workspace);
    const original = await fs.lstat(root);
    if (!original.isDirectory() || path.relative(root, await fs.realpath(root))) throw denied();
    const allowed = paths.map((value) => path.resolve(root, relativePath(value)));
    const excluded = otherWorkspaces.map((value) => path.resolve(value)).filter((value) => inside(root, value));
    const authorize = (target) => inside(root, target)
      && allowed.some((entry) => inside(entry, target))
      && !excluded.some((entry) => inside(entry, target));

    async function resolve(value) {
      signal?.throwIfAborted();
      const rel = relativePath(value);
      const target = path.resolve(root, rel);
      if (!authorize(target) || !sameFile(original, await fs.lstat(root))) throw denied();
      let current = root;
      for (const component of rel === '.' ? [] : rel.split(path.sep)) {
        current = path.join(current, component);
        const info = await fs.lstat(current);
        if (info.dev !== original.dev || info.isSymbolicLink()
          || (info.isDirectory() && await nestedRepository(current))) throw denied();
      }
      if (path.relative(target, await fs.realpath(target))) throw denied();
      return target;
    }

    for (const value of paths) await resolve(value);
    let remainingCalls = 24;
    let remainingBytes = 4 * MAX_READ_BYTES;
    return {
      async read(value) {
        try {
          if (remainingCalls-- <= 0 || remainingBytes <= 0) throw denied();
          const target = await resolve(value);
          const before = await fs.lstat(target);
          if (!before.isFile() || before.nlink !== 1 || before.size > MAX_READ_BYTES) throw denied();
          const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
          try {
            const opened = await handle.stat();
            if (!opened.isFile() || opened.nlink !== 1 || !sameFile(before, opened)
              || !sameFile(opened, await fs.lstat(await resolve(value)))) throw denied();
            const buffer = Buffer.alloc(MAX_READ_BYTES + 1);
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            if (bytesRead > MAX_READ_BYTES || !sameFile(opened, await fs.lstat(await resolve(value)))
              || bytesRead > remainingBytes) throw denied();
            remainingBytes -= bytesRead;
            return { text: new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)) };
          } finally {
            await handle.close();
          }
        } catch {
          throw denied();
        }
      },
      async list(value) {
        try {
          if (remainingCalls-- <= 0) throw denied();
          const target = await resolve(value);
          const before = await fs.lstat(target);
          if (!before.isDirectory()) throw denied();
          const entries = [];
          let scanned = 0;
          for await (const entry of await fs.opendir(target)) {
            signal?.throwIfAborted();
            if (++scanned > 1000) break;
            if ((!entry.isFile() && !entry.isDirectory()) || blockedComponent.test(entry.name)
              || !authorize(path.join(target, entry.name))) continue;
            try {
              await resolve(path.join(value, entry.name));
            } catch {
              continue;
            }
            entries.push(entry.name);
            if (entries.length > 100) break;
          }
          if (!sameFile(before, await fs.lstat(await resolve(value)))) throw denied();
          return { entries: entries.slice(0, 100).sort(), truncated: scanned > 1000 || entries.length > 100 };
        } catch {
          throw denied();
        }
      },
    };
  } catch {
    throw denied();
  }
}

export function askReadTools(scope) {
  return [['ask_read_file', 'Read a UTF-8 file', scope.read], ['ask_list_directory', 'List a directory', scope.list]]
    .map(([name, description, execute]) => ({
      name,
      description: `${description} within the authorized repository paths. Use a repository-relative path.`,
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      execute: ({ path: relative }) => execute(relative),
    }));
}
