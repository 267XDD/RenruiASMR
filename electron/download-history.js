'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function createDownloadHistory(filePath) {
  let data;
  let queue = Promise.resolve();
  const run = (operation) => {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  };
  async function load() {
    if (data) return data;
    try {
      const saved = JSON.parse(await fs.readFile(filePath, 'utf8'));
      if (!Array.isArray(saved.records) || !Array.isArray(saved.importedRoots)) {
        throw new Error('下载历史文件格式异常');
      }
      data = saved;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      data = { records: [], importedRoots: [] };
    }
    return data;
  }
  async function save(next) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const temporary = filePath + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temporary, JSON.stringify(next), 'utf8');
      await fs.rename(temporary, filePath);
      data = next;
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }
  const fileKey = (file) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
  return {
    record(record) {
      return run(async () => {
        const current = await load();
        const records = current.records.filter((old) => old.id !== record.id &&
          !(old.imported && fileKey(old.outputPath) === fileKey(record.outputPath)));
        await save({ ...current, records: [...records, record] });
      });
    },
    list(directory, scanFiles) {
      return run(async () => {
        let current = await load();
        const key = fileKey(directory);
        if (!current.importedRoots.includes(key)) {
          const { root, files, skipped } = await scanFiles();
          const known = new Set(current.records.map((record) => fileKey(record.outputPath)));
          const imported = files.filter((file) => !known.has(fileKey(path.join(root, file.relativePath))))
            .map((file) => ({
              id: randomUUID(), title: file.title, rj: file.title.match(/RJ\d{6,}/i)?.[0] || '',
              format: file.format, outputPath: path.join(root, file.relativePath),
              size: file.size, finishedAt: file.modifiedAt, imported: true
            }));
          await save({
            records: [...current.records, ...imported],
            importedRoots: skipped ? current.importedRoots : [...current.importedRoots, key]
          });
          current = data;
        }
        return [...current.records].sort((a, b) => b.finishedAt - a.finishedAt);
      });
    },
    get(id) {
      return run(async () => (await load()).records.find((record) => record.id === id));
    }
  };
}

module.exports = { createDownloadHistory };
