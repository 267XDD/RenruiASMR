'use strict';
/**
 * 打包成免安装目录（portable）：
 *   node build/pack.js
 * 产物：dist/RenruiASMR-win32-x64/
 *
 * 可用 `node build/pack.js --out 其它目录名` 打到别处，
 * 方便程序还开着（exe 被占用）时先出包、稍后再替换。
 */

const path = require('path');
const fs = require('fs');
const { packager } = require('@electron/packager');

const ROOT = path.join(__dirname, '..');
const IGNORE = [
  /^\/_test_/,
  /^\/_smoke/,
  /^\/_t\d/,
  /^\/dist[^/\\]*($|\/)/,          // dist / dist_new / dist_旧版备份… 一律排除
  /^\/archive($|\/)/,
  /^\/_stage($|\/)/,
  /^\/build($|\/)/,
  /^\/\.git/,
  /^\/RenruiASMR-.*\.zip$/,       // 旧打包产物，别塞进 asar
  /^\/.*\.zip$/,                  // 根目录其它压缩包同理
  /^\/node_modules\/\.cache/,
  /^\/README\.md$/,
  /^\/docs($|\/)/,
  /^\/test($|\/)/,               // 回归测试不进发行包
  /^\/vendor($|\/)/,              // ffmpeg 单独拷到 resources/ffmpeg
  /^\/node_modules\/electron($|\/)/,      // Electron 运行时不进 asar
  /^\/node_modules\/@electron/,
  /^\/node_modules\/@electron-internal($|\/)/,
  /^\/node_modules\/hls\.js($|\/)/,      // 网页已经用 renderer/hls.min.js
  /^\/node_modules\/postject($|\/)/,
  /^\/node_modules\/\.bin($|\/)/,
  /^\/node_modules\/\.package-lock\.json$/,
  /^\/node_modules\/.*\.(?:map|ts|mts|cts)$/,
  /^\/node_modules\/cheerio\/(?:src|dist\/(?:browser|esm))($|\/)/,
  /^\/node_modules\/parse5\/dist\/(?!cjs(?:\/|$))/,
  /^\/node_modules\/undici\/(?:docs|scripts|types)($|\/)/,
  /^\/_/,
];

(async () => {
  const ffmpeg = path.join(ROOT, 'vendor', 'ffmpeg', 'ffmpeg.exe');
  if (!fs.existsSync(ffmpeg)) {
    console.warn('[warn] 未找到 vendor/ffmpeg/ffmpeg.exe，打包后的应用需要用户自行指定 ffmpeg');
  }

  // 允许 `node build/pack.js --out 目录名` 打到别处，
  // 这样程序还开着（exe 被占用）时也能先出包，稍后再替换
  const outArgIdx = process.argv.indexOf('--out');
  const outName = outArgIdx > 0 ? process.argv[outArgIdx + 1] : 'dist';

  const paths = await packager({
    dir: ROOT,
    out: path.join(ROOT, outName),
    name: 'RenruiASMR',
    appVersion: require(path.join(ROOT, 'package.json')).version,
    platform: 'win32',
    arch: 'x64',
    ...(process.env.ELECTRON_ZIP_DIR ? { electronZipDir: process.env.ELECTRON_ZIP_DIR } : {}),
    icon: path.join(ROOT, 'assets', 'icon.ico'),
    overwrite: true,
    asar: true,
    prune: true,
    ignore: IGNORE,
    win32metadata: {
      CompanyName: 'Renrui ASMR',
      FileDescription: '人瑞ASMR',
      ProductName: '人瑞ASMR',
      InternalName: 'RenruiASMR',
      OriginalFilename: 'RenruiASMR.exe'
    }
  });

  const out = paths[0];
  console.log('打包完成:', out);

  // ffmpeg 需要真实文件路径，asar 内无法直接执行。
  // 直接放 exe 要占 87MB；压成 .gz 只有 32MB，首次运行时解压到 userData 即可。
  const resDir = path.join(out, 'resources', 'ffmpeg');
  fs.mkdirSync(resDir, { recursive: true });
  if (fs.existsSync(ffmpeg)) {
    const zlib = require('zlib');
    const raw = fs.readFileSync(ffmpeg);
    const gz = zlib.gzipSync(raw, { level: 9 });
    fs.writeFileSync(path.join(resDir, 'ffmpeg.exe.gz'), gz);
    console.log(`已内嵌 ffmpeg（压缩）：${(raw.length / 1e6).toFixed(1)} MB → ${(gz.length / 1e6).toFixed(1)} MB`);
  }
  fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(out, '使用说明.md'));

  // 清理 asar 内无用的 ffmpeg 副本（如果被拷进去了）
  const dup = path.join(out, 'resources', 'app.asar.unpacked', 'vendor', 'ffmpeg', 'ffmpeg.exe');
  if (fs.existsSync(dup)) {
    fs.rmSync(path.dirname(dup), { recursive: true, force: true });
    console.log('已移除重复的 ffmpeg 副本');
  }

  // 语言包：55 个语言文件占 40MB，只留中文和英文
  const locDir = path.join(out, 'locales');
  if (fs.existsSync(locDir)) {
    const keep = new Set(['zh-CN.pak', 'zh-TW.pak', 'en-US.pak', 'en-GB.pak']);
    let removed = 0, freed = 0;
    for (const f of fs.readdirSync(locDir)) {
      if (keep.has(f)) continue;
      const p = path.join(locDir, f);
      try {
        freed += fs.statSync(p).size;
        fs.rmSync(p);
        removed++;
      } catch {}
    }
    console.log(`已精简语言包：删除 ${removed} 个，省下 ${(freed / 1e6).toFixed(1)} MB`);
  }

  // 顺带报告最终体积
  let total = 0;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else { try { total += fs.statSync(p).size; } catch {} }
    }
  };
  walk(out);
  console.log(`最终体积：${(total / 1e6).toFixed(0)} MB`);
})().catch((e) => {
  console.error('打包失败:', e);
  process.exit(1);
});
