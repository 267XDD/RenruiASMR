'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('cheerio');
const { extractMedia, protectedPlaylist } = require('../electron/media-source');
const base = 'https://site.example.test/101/';
const media = (html) => extractMedia(load(html), base);

test('recognizes ordinary video and audio sources even outside HLS', () => {
  assert.deepEqual(media('<video controls><source src="//cdn.example.test/work.MP4?version=2&amp;a=b" type="video/mp4"></video>'), {
    audioUrl: 'https://cdn.example.test/work.MP4?version=2&a=b', mediaKind: 'file', mediaSource: 'video'
  });
  assert.deepEqual(media('<video src="/sample.mp4"></video><audio data-src="/audio/123" type="audio/mpeg"></audio>'), {
    audioUrl: 'https://site.example.test/audio/123', mediaKind: 'file', mediaSource: 'audio'
  });
  assert.equal(media('<video><source src="/stream" type="application/vnd.apple.mpegurl"></video>').mediaKind, 'hls');
});

test('supports explicit audio and video metadata and legacy public playlists', () => {
  assert.equal(media('<meta property="og:video:secure_url" content="https://cdn.example.test/normal.mp4">').mediaSource, 'video');
  assert.equal(media('<script type="application/ld+json">{"@graph":[{"@type":"VideoObject","contentUrl":"/media.webm"}]}</script>').mediaKind, 'file');
  assert.equal(media('<script>var audioSrc = "/media.m3u8";</script>').mediaKind, 'hls');
  assert.equal(media('<div><source src="/media.m3u8"></div>').audioUrl, 'https://site.example.test/media.m3u8');
});

test('distinguishes embeds, protected declarations and missing media without treating them as direct downloads', () => {
  assert.equal(media('<iframe src="https://cdn.example.test/embed/123" allowfullscreen></iframe>').mediaSource, 'embedded');
  assert.equal(media('<video data-drm="true" src="/protected.mp4"></video><script>var videoSrc="/protected.mp4";</script>').mediaSource, 'protected');
  assert.equal(media('<script type="application/ld+json">{"@type":"VideoObject","contentUrl":"https://cdn.example.test/stream.m3u8","isEncrypted":true}</script>').mediaSource, 'protected');
  assert.equal(media('<video src="https://127.0.0.1/current.mp4"></video>').audioUrl, '');
  assert.equal(media('<video src="file:///local/video.mp4"></video>').audioUrl, '');
  assert.equal(media('<a href="/other.mp4">unrelated link</a>').mediaSource, 'missing');
  assert.equal(protectedPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=NONE'), false);
  assert.equal(protectedPlaylist('#EXTM3U\n#EXT-X-SESSION-KEY:KEYFORMAT="a",METHOD=SAMPLE-AES'), true);
});
