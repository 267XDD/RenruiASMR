'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const AUDIO_EXTENSIONS = new Set([
  '.m4a', '.mp3', '.wav', '.flac', '.aac', '.ogg', '.oga', '.opus',
  '.wma', '.aif', '.aiff', '.mka', '.alac', '.ape', '.wv'
]);

function isLocalEntry(name) {
  return !name.startsWith('.') && name.toLowerCase() !== 'system volume information';
}

function isWithinRoot(root, file) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' &&
    !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function scanLocalAudio(directory, excluded = () => false) {
  const root = path.resolve(directory);
  const pending = [root];
  const files = [];
  let skipped = 0;
  while (pending.length) {
    const folder = pending.pop();
    let entries;
    try {
      entries = await fs.readdir(folder, { withFileTypes: true });
    } catch (error) {
      if (folder === root && error.code !== 'ENOENT') throw error;
      if (folder !== root && error.code !== 'ENOENT') skipped++;
      continue;
    }
    for (let index = 0; index < entries.length; index += 32) {
      await Promise.all(entries.slice(index, index + 32).map(async (entry) => {
        if (!isLocalEntry(entry.name)) return;
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) {
          pending.push(file);
          return;
        }
        const ext = path.extname(entry.name);
        if (!entry.isFile() || !AUDIO_EXTENSIONS.has(ext.toLowerCase()) || excluded(file)) return;
        try {
          const stat = await fs.lstat(file);
          if (!stat.isFile() || !stat.size || excluded(file)) return;
          files.push({
            relativePath: path.relative(root, file),
            folder: path.relative(root, folder),
            title: path.basename(entry.name, ext),
            format: ext.slice(1).toUpperCase(),
            size: stat.size,
            modifiedAt: stat.mtimeMs
          });
        } catch (error) {
          if (error.code !== 'ENOENT') skipped++;
        }
      }));
    }
  }
  files.sort((a, b) => b.modifiedAt - a.modifiedAt || a.relativePath.localeCompare(b.relativePath, 'zh-CN'));
  return { root, files, skipped };
}

async function resolveLocalAudio(directory, relativePath) {
  const unavailable = () => new Error('找不到该音频，请刷新本地库');
  if (typeof relativePath !== 'string' || path.isAbsolute(relativePath) ||
      (process.platform === 'win32' && relativePath.includes(':')) ||
      !AUDIO_EXTENSIONS.has(path.extname(relativePath).toLowerCase())) throw unavailable();
  const root = path.resolve(directory);
  const file = path.resolve(root, relativePath);
  if (!isWithinRoot(root, file) || !path.relative(root, file).split(path.sep).every(isLocalEntry)) {
    throw unavailable();
  }
  try {
    const [realRoot, realFile, stat] = await Promise.all([
      fs.realpath(root), fs.realpath(file), fs.lstat(file)
    ]);
    if (stat.isFile() && stat.size > 0 && isWithinRoot(realRoot, realFile)) return realFile;
  } catch { /* 文件可能已被移动。 */ }
  throw unavailable();
}

module.exports = { scanLocalAudio, resolveLocalAudio };
