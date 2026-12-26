'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { saveMediaResponse, directInput, audioMapping } = require('../electron/direct-media');

const run = promisify(execFile);
const ffmpeg = process.env.FFMPEG_PATH ||
  path.resolve(__dirname, '../vendor/ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const containsFFmpeg = existsSync(ffmpeg);
const tempDir = async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'renrui-direct-test-'));
  t.after(async () => {
    // The test owns only its explicitly named temporary files.
    for (const name of await fs.readdir(dir)) await fs.unlink(path.join(dir, name));
    await fs.rmdir(dir);
  });
  return dir;
};

test('ordinary direct media is streamed to disk; HTTP errors and HTML are not saved as media', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'source.media');
  const data = Buffer.from('fixture');
  const progress = [];
  const bytes = await saveMediaResponse(new Response(data, { headers: {
    'Content-Type': 'video/mp4', 'Content-Length': String(data.length)
  } }), file, { setTotal: (n) => progress.push(n), onChunk: (n) => progress.push(n) });
  assert.equal(bytes, data.length);
  assert.deepEqual(progress, [data.length, data.length]);
  assert.deepEqual(await fs.readFile(file), data);
  const rejectedFile = path.join(dir, 'rejected.media');
  await assert.rejects(saveMediaResponse(new Response('HTML'), rejectedFile), /没有返回可下载/);
  await assert.rejects(saveMediaResponse(new Response('blocked', { status: 403 }), rejectedFile), /HTTP 403/);
  assert.equal(existsSync(rejectedFile), false);
});

test('FFmpeg extracts only an audio track from ordinary MP4 and rejects a video without audio', { skip: !containsFFmpeg }, async (t) => {
  const dir = await tempDir(t);
  const source = path.join(dir, 'fixture.mp4'), silent = path.join(dir, 'silent.mp4');
  const audio = path.join(dir, 'out.m4a'), mp3 = path.join(dir, 'out.mp3');
  const frameInput = ['-f', 'lavfi', '-i', 'color=blue:s=96x64:r=8'];
  const call = (args) => run(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args], { windowsHide: true });
  await call([...frameInput, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-t', '0.8', '-c:v', 'mpeg4', '-c:a', 'aac', source]);
  await call([...frameInput, '-t', '0.8', '-c:v', 'mpeg4', '-an', silent]);
  const { stdout } = await call(['-progress', 'pipe:1', '-nostats', ...directInput(source), ...audioMapping('m4a', true, false), audio]);
  assert.match(stdout, /out_time_us=\d+/);
  await call([...directInput(source), ...audioMapping('mp3', true, false), mp3]);
  for (const output of [audio, mp3]) {
    const { stderr } = await run(ffmpeg, ['-hide_banner', '-i', output, '-f', 'null', '-'], { windowsHide: true });
    assert.match(stderr, /Stream .*Audio:/);
    assert.doesNotMatch(stderr, /Stream .*Video:/);
  }
  await assert.rejects(call([...directInput(silent), ...audioMapping('m4a', true, false), path.join(dir, 'missing.m4a')]),
    (error) => /matches no streams/.test(error.stderr));
});
