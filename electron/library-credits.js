'use strict';

const { execFile } = require('node:child_process');
const { titleCredits, resolveActors } = require('./work-labels');

function readArtist(ffmpeg, file) {
  if (!ffmpeg) return Promise.resolve('');
  return new Promise(resolve => {
    execFile(ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe',
      '-i', file, '-map_chapters', '-1', '-f', 'ffmetadata', 'pipe:1'],
    { windowsHide: true, timeout: 8000, maxBuffer: 512 * 1024 }, (err, text) => {
      const artist = !err && /^artist=([^\r\n]+)/im.exec(text);
      resolve(artist ? artist[1].replace(/\\([\\=;#])/g, '$1').trim() : '');
    });
  });
}

async function libraryCredits(title, artist, getIndex, findWork) {
  const explicit = titleCredits(title);
  const cv = artist || explicit;
  const rj = title.match(/\bRJ\d{6,9}(?!\d)/i)?.[0].toUpperCase();
  if (!cv && !rj) return [];
  const index = await getIndex().catch(() => ({}));
  let actors = resolveActors(cv, [], index);
  const complete = list => list.length && list.every(a => a.jp);
  if (!complete(actors) && explicit) {
    const fromTitle = resolveActors(explicit, [], index);
    if (complete(fromTitle) && fromTitle.length >= actors.length) actors = fromTitle;
  }
  if (!complete(actors) && rj) {
    const work = await findWork(rj).catch(() => null);
    if (work?.rj === rj && work.cv) {
      const fromWork = resolveActors(work.cv, work.cvTags, index);
      if (fromWork.filter(a => a.jp).length > actors.filter(a => a.jp).length) actors = fromWork;
    }
  }
  return actors.filter(a => a.jp).map(({jp, slug}) => ({jp, slug}));
}

module.exports = { readArtist, libraryCredits };
