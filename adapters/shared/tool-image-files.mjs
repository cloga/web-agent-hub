import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const MAX_TOOL_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_TOOL_IMAGE_TOTAL_BYTES = 3 * MAX_TOOL_IMAGE_BYTES;
export const isHubImageTool = (name) => ['device_take_photo', 'tv_capture_screen', 'phone_screenshot'].includes(name);
const IMAGE_TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.gif': 'image/gif',
};

export function reserveToolImages(images, seen) {
  const reserved = [];
  const fresh = !seen ? images : images.filter(({ data }) => {
    const hash = createHash('sha256').update(data).digest('hex');
    if (seen.has(hash)) return false;
    seen.add(hash);
    reserved.push(hash);
    return true;
  });
  return { fresh, rollback: () => reserved.forEach((hash) => seen.delete(hash)) };
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function sniffImage(data) {
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (data.subarray(0, 4).toString('ascii') === 'RIFF'
    && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

export async function readToolImageFiles(result, workspaceDir, {
  maxImageBytes = MAX_TOOL_IMAGE_BYTES, maxTotalBytes = MAX_TOOL_IMAGE_TOTAL_BYTES,
} = {}) {
  const paths = Array.isArray(result?.localPaths) && result.localPaths.length
    ? result.localPaths : result?.localPath ? [result.localPath] : [];
  if (!paths.length) return [];
  if (!workspaceDir) throw new Error('Image output requires the active session workspace.');
  if (paths.length > 3) throw new Error('Image output supports at most 3 images.');
  const workspaceAlias = path.resolve(workspaceDir);
  const workspace = await fs.realpath(workspaceAlias);
  const root = path.join(workspace, '.hub-uploads');
  const aliasRoot = path.join(workspaceAlias, '.hub-uploads');
  if (path.relative(root, await fs.realpath(root)) !== '') throw new Error('Image upload root must not be a symlink.');
  const images = [];
  let totalBytes = 0;
  for (const candidate of paths) {
    if (typeof candidate !== 'string' || !candidate || candidate.includes('\0')
      || candidate.split(/[\\/]/).includes('..')) throw new Error('Invalid image path or path traversal.');
    const aliasTarget = path.resolve(workspaceAlias, candidate);
    // Materialized paths may use the session's symlink/junction alias rather than its real workspace.
    const target = isInside(aliasRoot, aliasTarget)
      ? path.resolve(root, path.relative(aliasRoot, aliasTarget)) : aliasTarget;
    if (!isInside(root, target)) throw new Error('Image path escapes session uploads.');
    const real = await fs.realpath(target);
    if (!isInside(root, real)) throw new Error('Image symlink escapes session uploads.');
    const mediaType = IMAGE_TYPES[path.extname(real).toLowerCase()];
    if (!mediaType) throw new Error('Unsupported image file extension.');
    const file = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size <= 0 || info.size > Math.min(MAX_TOOL_IMAGE_BYTES, maxImageBytes)
        || totalBytes + info.size > Math.min(MAX_TOOL_IMAGE_TOTAL_BYTES, maxTotalBytes)) {
        throw new Error('Image exceeds per-file or total byte limits, or is not a regular file.');
      }
      // A bounded read also covers a file growing after stat().
      const data = Buffer.alloc(info.size + 1);
      const { bytesRead } = await file.read(data, 0, data.length, 0);
      if (bytesRead !== info.size) throw new Error('Image changed during read.');
      const bytes = data.subarray(0, bytesRead);
      if (sniffImage(bytes) !== mediaType) throw new Error('Image signature does not match its extension.');
      totalBytes += bytesRead;
      images.push({ data: bytes, mediaType, name: path.basename(real) });
    } finally {
      await file.close();
    }
  }
  return images;
}
