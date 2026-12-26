'use strict';

const fs = require('node:fs');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024;
const isMediaType = (type) => /^(?:audio\/|video\/|application\/(?:octet-stream|mp4|ogg|x-matroska)(?:;|$))/i.test(type);

async function saveMediaResponse(response, filename, { signal, waitUntilReady, setTotal, onChunk } = {}) {
  if (!response.ok || response.status === 206) {
    await response.body?.cancel().catch(() => {});
    throw new Error(response.status === 206 ? '服务器只返回了部分媒体' : `HTTP ${response.status}`);
  }
  const type = (response.headers.get('content-type') || '').trim();
  const length = Number(response.headers.get('content-length') || 0);
  if (!response.body || (type && !isMediaType(type)) || length > MAX_FILE_BYTES) {
    await response.body?.cancel().catch(() => {});
    if (length > MAX_FILE_BYTES) throw new Error('媒体文件超过 4 GiB 上限');
    throw new Error('媒体地址没有返回可下载的音频或视频文件');
  }
  const expected = response.headers.get('content-encoding') ? 0 : length;
  setTotal?.(expected);
  let bytes = 0;
  const chunks = async function* () {
    for await (const chunk of Readable.fromWeb(response.body)) {
      await waitUntilReady?.();
      signal?.throwIfAborted();
      bytes += chunk.length;
      if (bytes > MAX_FILE_BYTES) throw new Error('媒体文件超过 4 GiB 上限');
      onChunk?.(bytes);
      yield chunk;
    }
  };
  await pipeline(chunks(), fs.createWriteStream(filename, { flags: 'wx' }), { signal });
  if (!bytes || (expected && bytes !== expected)) throw new Error('媒体文件不完整');
  return bytes;
}

function directInput(filename) {
  // Treat the downloaded input as a local media container, never a secondary playlist.
  return ['-xerror', '-protocol_whitelist', 'file',
    '-format_whitelist', 'mov,mp4,m4a,matroska,webm,ogg,mp3,wav,flac,aac',
    '-i', filename];
}

function audioMapping(format, direct, withCover) {
  const args = ['-map', '0:a:0', '-sn', '-dn'];
  if (format === 'mp3') args.push('-c:a', 'libmp3lame', '-q:a', '2');
  else if (direct) args.push('-c:a', 'aac', '-b:a', '192k');
  else args.push('-c:a', 'copy');
  if (withCover) {
    args.push('-map', '1:v:0', '-c:v', 'mjpeg');
    if (format === 'mp3') args.push('-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)');
    else args.push('-disposition:v:0', 'attached_pic');
  } else args.push('-vn');
  return args;
}

module.exports = { saveMediaResponse, directInput, audioMapping };
