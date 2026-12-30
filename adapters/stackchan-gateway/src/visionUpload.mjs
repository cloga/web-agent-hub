export const HOMEWORK_PHOTO_PREFIX = '__stackchan_homework_private__:';

export function parseVisionUpload(rawBuf, contentType = '') {
  if (!rawBuf || rawBuf.length < 4) return {};
  if (rawBuf[0] === 0xff && rawBuf[1] === 0xd8) return { jpeg: rawBuf };

  let jpeg;
  let homeworkRequestId = '';
  const boundaryMatch = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (boundaryMatch) {
    const boundary = Buffer.from(`--${boundaryMatch[1] || boundaryMatch[2]}`, 'utf8');
    let pos = rawBuf.indexOf(boundary);
    while (pos >= 0) {
      const nextPos = rawBuf.indexOf(boundary, pos + boundary.length);
      if (nextPos < 0) break;
      const part = rawBuf.subarray(pos + boundary.length, nextPos);
      let sepIdx = part.indexOf(Buffer.from('\r\n\r\n'));
      let sepLen = 4;
      if (sepIdx < 0) {
        sepIdx = part.indexOf(Buffer.from('\n\n'));
        sepLen = 2;
      }
      if (sepIdx >= 0) {
        let body = part.subarray(sepIdx + sepLen);
        if (body.at(-1) === 0x0a) body = body.subarray(0, body.at(-2) === 0x0d ? -2 : -1);
        if (!jpeg && body.length >= 4 && body[0] === 0xff && body[1] === 0xd8) {
          jpeg = body;
        } else if (body.length === HOMEWORK_PHOTO_PREFIX.length + 36
          && /(?:^|\n)Content-Disposition:[^\r\n]*;\s*name="question"\s*(?:\r?\n|$)/i.test(part.toString('utf8', 0, sepIdx))) {
          const question = body.toString('ascii');
          const id = question.slice(HOMEWORK_PHOTO_PREFIX.length);
          if (question.startsWith(HOMEWORK_PHOTO_PREFIX) && /^[0-9a-f-]{36}$/.test(id)) homeworkRequestId = id;
        }
      }
      pos = nextPos;
    }
  }
  if (!jpeg) {
    // Non-standard firmware may embed a JPEG without valid multipart headers.
    const soi = rawBuf.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
    const eoi = rawBuf.lastIndexOf(Buffer.from([0xff, 0xd9]));
    if (soi >= 0 && eoi > soi + 4) jpeg = rawBuf.subarray(soi, eoi + 2);
  }
  return { jpeg, homeworkRequestId };
}
