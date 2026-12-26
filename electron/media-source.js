'use strict';
const { isIP } = require('node:net');

// Recognize ordinary, explicitly declared media. An embed page isn't a media URL.
function mediaUrl(value, base) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim(), base);
    const host = url.hostname.replace(/\.$/, '');
    return url.protocol === 'https:' && !url.username && !url.password &&
      host.includes('.') && !isIP(host) && !/\.(?:localhost|local|internal)$/.test(host) ? url : null;
  } catch { return null; }
}

function classify(value, base, mime = '') {
  const url = mediaUrl(value, base);
  if (!url) return null;
  const type = mime.toLowerCase().split(';')[0].trim();
  const ext = /\.([a-z0-9]+)$/i.exec(url.pathname)?.[1].toLowerCase() || '';
  if (ext === 'm3u8' || /^(?:application|audio)\/(?:vnd\.apple\.mpegurl|x-mpegurl|mpegurl)$/.test(type)) {
    return { url: url.href, kind: 'hls' };
  }
  if (/^(?:mp4|m4a|m4v|webm|mp3|ogg|oga|opus|flac|wav|aac)$/.test(ext) ||
    /^(?:video\/(?:mp4|webm|ogg)|audio\/(?:mp4|x-m4a|webm|mpeg|mp3|ogg|opus|flac|wav|x-wav|aac))$/.test(type)) {
    return { url: url.href, kind: 'file' };
  }
  return null;
}

function extractMedia($, base) {
  let protectedMedia = false;
  const found = [];
  const add = (value, mime, medium) => {
    const source = classify(value, base, mime);
    if (source) found.push({ ...source, medium });
  };
  $('audio, video').each((_, player) => {
    const element = $(player);
    if (element.is('[data-drm]:not([data-drm="false"]), [data-key-system], [data-license-url]') ||
        element.find('source[data-drm]:not([data-drm="false"]), source[data-key-system], source[data-license-url]').length) {
      protectedMedia = true;
      return;
    }
    const medium = player.name;
    for (const source of [player, ...element.children('source').toArray()]) {
      const node = $(source);
      add(node.attr('src'), node.attr('type'), medium);
      add(node.attr('data-src'), node.attr('type'), medium);
    }
  });
  if (!found.length && !protectedMedia) {
    $('source[src]').each((_, el) => {
      const node = $(el);
      if (node.closest('picture').length) return;
      const source = classify(node.attr('src'), base, node.attr('type'));
      if (source?.kind === 'hls') found.push({ ...source, medium: '' });
    });
    $('meta[property="og:audio"], meta[property="og:audio:url"], meta[property="og:audio:secure_url"], meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"]').each((_, el) => {
      const medium = $(el).attr('property').startsWith('og:audio') ? 'audio' : 'video';
      add($(el).attr('content'), $(`meta[property="og:${medium}:type"]`).first().attr('content'), medium);
    });
    $('script[type="application/ld+json"]').each((_, el) => {
      let schema;
      try { schema = JSON.parse($(el).text()); } catch { return; }
      const walk = (obj, depth) => {
        if (depth > 8 || !obj || typeof obj !== 'object') return;
        const types = [obj['@type']].flat();
        const medium = types.includes('AudioObject') ? 'audio' : types.includes('VideoObject') ? 'video' : '';
        if (medium && typeof obj.contentUrl === 'string') {
          if (obj.isEncrypted || obj.drm) protectedMedia = true;
          else add(obj.contentUrl, typeof obj.encodingFormat === 'string' ? obj.encodingFormat : '', medium);
        }
        for (const value of Object.values(obj)) walk(value, depth + 1);
      };
      walk(schema, 0);
    });
    if (!protectedMedia) $('script:not([src])').each((_, el) => {
      const code = $(el).text();
      for (const [, medium, value] of code.matchAll(/\b(audio|video)Src\s*=\s*['"]([^'"\r\n]+)['"]/gi)) {
        add(value, '', medium.toLowerCase());
      }
    });
    if (!found.length && !protectedMedia) {
      // Older pages may expose a playlist as an inline player option instead of an audio element.
      const old = /["'](https:\/\/[^"'\s]+\.m3u8(?:\?[^"'\s]*)?)["']/i.exec($.html());
      if (old) add(old[1], '', '');
    }
  }
  const selected = found.find((source) => source.medium === 'audio') || found[0];
  if (selected) return {
    audioUrl: selected.url, mediaKind: selected.kind, mediaSource: selected.medium
  };
  const embed = $('iframe[src], iframe[data-src]').toArray().some((el) => {
    const node = $(el);
    return node.is('[allowfullscreen]') || /(?:\/embed\/|\/player\/)/i.test(node.attr('src') || node.attr('data-src') || '');
  });
  return {
    audioUrl: '', mediaKind: '',
    mediaSource: protectedMedia ? 'protected' : embed || $('audio,video').length ? 'embedded' : 'missing'
  };
}

const protectedPlaylist = (text) => text.split(/\r?\n/).some((line) => {
  const key = /^\s*#EXT-X-(?:SESSION-)?KEY:(.*)/i.exec(line);
  return key && !/(?:^|,)\s*METHOD=NONE\s*(?:,|$)/i.test(key[1]);
});

module.exports = { classify, extractMedia, mediaUrl, protectedPlaylist };
