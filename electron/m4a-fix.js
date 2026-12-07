/**
 * 修正 m4a 的 stts 时长表。
 *
 * 背景
 * ----
 * 用 `-c:a copy` 把多个 AAC 分片流拷贝合并成一个 m4a 时，ffmpeg 会把每个分片
 * 自带的 stts（时间-样本表）原样抄过来。拼缝处的采样数与 1024 不对齐，于是写出
 * 大量 `delta=1`、`delta=1022` 之类的条目，「容器声明时长」就比真实音频短了
 * 百分之一到二（实测 3 小时的作品短 117 秒，15 小时的作品短 1003 秒）。
 *
 * 播放器按容器时长推进播放进度，而字幕是按解码出来的样本时长生成的，
 * 于是字幕越播越偏，末尾能差好几分钟。
 *
 * 做法
 * ----
 * 把 stts 改写成单条目 `(样本数, 每帧样本数)`，腾出的空间用 `free` 盒子补在
 * moov 末尾，让 moov 总长度保持不变 —— mdat 不动，stco/co64 里的块偏移全部
 * 依然有效，音频码流一个字节都不改，属无损修补。
 * 同时把 mvhd / tkhd / mdhd / elst 里的时长改成真实时长。
 */
'use strict';

const fs = require('fs');

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'udta']);

function readAt(fd, pos, len) {
  const b = Buffer.allocUnsafe(len);
  const n = fs.readSync(fd, b, 0, len, pos);
  return n === len ? b : b.subarray(0, n);
}

/** 遍历 [start, end) 内的同级盒子。 */
function* iterBoxes(buf, start, end) {
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    let hdr = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = Number(buf.readBigUInt64BE(pos + 8));
      hdr = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < hdr || pos + size > end) break;
    yield { type, start: pos, size, hdr };
    pos += size;
  }
}

function makeBox(type, payload, hdr = 8) {
  if (hdr === 16) {
    const head = Buffer.alloc(16);
    head.writeUInt32BE(1, 0);
    head.write(type, 4, 'latin1');
    head.writeBigUInt64BE(BigInt(16 + payload.length), 8);
    return Buffer.concat([head, payload]);
  }
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, payload]);
}

/** 在顶层盒子里找 moov，返回 { offset, size }。 */
function findMoovInFile(fd, fileSize) {
  let pos = 0;
  while (pos + 8 <= fileSize) {
    const head = readAt(fd, pos, 16);
    if (head.length < 8) return null;
    let size = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    let hdr = 8;
    if (size === 1) {
      if (head.length < 16) return null;
      size = Number(head.readBigUInt64BE(8));
      hdr = 16;
    } else if (size === 0) {
      size = fileSize - pos;
    }
    if (size < hdr || pos + size > fileSize) return null;
    if (type === 'moov') return { offset: pos, size };
    pos += size;
  }
  return null;
}

function readTime(buf, payloadOff, version) {
  const tsOff = payloadOff + (version === 1 ? 20 : 12);
  const timescale = buf.readUInt32BE(tsOff);
  const duration = version === 1
    ? Number(buf.readBigUInt64BE(payloadOff + 24))
    : buf.readUInt32BE(payloadOff + 16);
  return { timescale, duration };
}

/**
 * 修正 m4a 的 stts 时长表（就地改写，音频数据不动）。
 * @param {string} filePath
 * @returns {{fixed: boolean, oldDuration: number, newDuration: number, reason?: string}}
 */
function fixM4aTimeline(filePath) {
  const fd = fs.openSync(filePath, 'r+');
  try {
    const fileSize = fs.fstatSync(fd).size;
    const loc = findMoovInFile(fd, fileSize);
    if (!loc) return { fixed: false, oldDuration: 0, newDuration: 0, reason: '不是 MP4 系容器' };

    const moovBuf = readAt(fd, loc.offset, loc.size);
    const moovHdr = moovBuf.readUInt32BE(0) === 1 ? 16 : 8;

    // 逐轨收集时间轴相关的盒子
    const collect = (start, end, acc) => {
      for (const b of iterBoxes(moovBuf, start, end)) {
        if (b.type === 'hdlr') {
          acc.handler = moovBuf.toString('latin1', b.start + b.hdr + 8, b.start + b.hdr + 12);
        } else if (b.type === 'mdhd') acc.mdhd = b;
        else if (b.type === 'tkhd') acc.tkhd = b;
        else if (b.type === 'stts') acc.stts = b;
        else if (b.type === 'stsz') acc.stsz = b;
        else if (b.type === 'elst') acc.elst = b;
        else if (CONTAINERS.has(b.type)) collect(b.start + b.hdr, b.start + b.size, acc);
      }
      return acc;
    };

    const tracks = [];
    for (const trak of iterBoxes(moovBuf, moovHdr, loc.size)) {
      if (trak.type !== 'trak') continue;
      tracks.push(collect(trak.start + trak.hdr, trak.start + trak.size, {}));
    }

    const audio = tracks.find((t) => t.handler === 'soun' && t.stts);
    if (!audio) return { fixed: false, oldDuration: 0, newDuration: 0, reason: '没有音轨' };

    // stts
    const sttsEnd = audio.stts.start + audio.stts.size;
    const count = moovBuf.readUInt32BE(audio.stts.start + audio.stts.hdr + 4);
    const entries = [];
    let off = audio.stts.start + audio.stts.hdr + 8;
    for (let i = 0; i < count && off + 8 <= sttsEnd; i++) {
      entries.push([moovBuf.readUInt32BE(off), moovBuf.readUInt32BE(off + 4)]);
      off += 8;
    }
    if (!entries.length) return { fixed: false, oldDuration: 0, newDuration: 0, reason: 'stts 为空' };

    // 样本数：优先 stsz，缺失时用 stts 的 count 之和
    let sampleCount = 0;
    if (audio.stsz) sampleCount = moovBuf.readUInt32BE(audio.stsz.start + audio.stsz.hdr + 8);
    if (!sampleCount) sampleCount = entries.reduce((a, [c]) => a + c, 0);

    // 每帧样本数 = 出现次数最多的 delta（AAC 一般是 1024）
    const weight = new Map();
    for (const [c, d] of entries) weight.set(d, (weight.get(d) || 0) + c);
    let frameSize = 0;
    let best = -1;
    for (const [d, c] of weight) if (c > best) { best = c; frameSize = d; }
    if (!frameSize) return { fixed: false, oldDuration: 0, newDuration: 0, reason: '无法判定帧长' };

    const ts = audio.mdhd
      ? readTime(moovBuf, audio.mdhd.start + audio.mdhd.hdr, moovBuf[audio.mdhd.start + audio.mdhd.hdr]).timescale
      : 0;
    const oldTotal = entries.reduce((a, [c, d]) => a + c * d, 0);
    const newTotal = sampleCount * frameSize;
    const oldDuration = ts ? oldTotal / ts : 0;
    const newDuration = ts ? newTotal / ts : 0;

    // 偏差小于 0.1% 视为正常
    if (!oldTotal || !newTotal || Math.abs(oldTotal - newTotal) / newTotal <= 0.001) {
      return { fixed: false, oldDuration, newDuration };
    }

    // 重建 stts：单条目 (sampleCount, frameSize)
    const sttsPayload = Buffer.alloc(16);
    sttsPayload.writeUInt32BE(0, 0);
    sttsPayload.writeUInt32BE(1, 4);
    sttsPayload.writeUInt32BE(sampleCount, 8);
    sttsPayload.writeUInt32BE(frameSize, 12);
    const newStts = makeBox('stts', sttsPayload);

    const replace = new Map([[audio.stts.start, newStts]]);
    const rebuild = (start, end) => {
      const parts = [];
      for (const b of iterBoxes(moovBuf, start, end)) {
        if (replace.has(b.start)) { parts.push(replace.get(b.start)); continue; }
        if (CONTAINERS.has(b.type)) {
          parts.push(makeBox(b.type, rebuild(b.start + b.hdr, b.start + b.size), b.hdr));
          continue;
        }
        parts.push(moovBuf.subarray(b.start, b.start + b.size));
      }
      return Buffer.concat(parts);
    };

    let payload = rebuild(moovHdr, loc.size);
    const spare = loc.size - moovHdr - payload.length;
    if (spare < 0) return { fixed: false, oldDuration, newDuration, reason: '重建后变大，放弃' };
    if (spare >= 8) {
      const freeHead = Buffer.alloc(8);
      freeHead.writeUInt32BE(spare, 0);
      freeHead.write('free', 4, 'latin1');
      payload = Buffer.concat([payload, freeHead, Buffer.alloc(spare - 8)]);
    }
    const outMoov = makeBox('moov', payload, moovHdr);
    if (outMoov.length !== loc.size) {
      return { fixed: false, oldDuration, newDuration, reason: `重建后长度不符 ${outMoov.length} != ${loc.size}` };
    }

    // 更新时长字段
    const outHdr = outMoov.readUInt32BE(0) === 1 ? 16 : 8;
    let movieTimescale = 1000;
    for (const b of iterBoxes(outMoov, outHdr, outMoov.length)) {
      if (b.type === 'mvhd') {
        const v = outMoov[b.start + b.hdr];
        const t = readTime(outMoov, b.start + b.hdr, v);
        if (t.timescale) {
          movieTimescale = t.timescale;
          const dur = Math.round(newDuration * t.timescale);
          if (v === 1) outMoov.writeBigUInt64BE(BigInt(dur), b.start + b.hdr + 24);
          else outMoov.writeUInt32BE(dur, b.start + b.hdr + 16);
        }
        break;
      }
    }

    const patch = (start, end) => {
      for (const b of iterBoxes(outMoov, start, end)) {
        if (b.type === 'mdhd') {
          const v = outMoov[b.start + b.hdr];
          const t = readTime(outMoov, b.start + b.hdr, v);
          const dur = Math.round(newDuration * (t.timescale || ts));
          if (v === 1) outMoov.writeBigUInt64BE(BigInt(dur), b.start + b.hdr + 24);
          else outMoov.writeUInt32BE(dur, b.start + b.hdr + 16);
        } else if (b.type === 'tkhd') {
          const v = outMoov[b.start + b.hdr];
          const dur = Math.round(newDuration * movieTimescale);
          if (v === 1) outMoov.writeBigUInt64BE(BigInt(dur), b.start + b.hdr + 28);
          else outMoov.writeUInt32BE(dur, b.start + b.hdr + 20);
        } else if (b.type === 'elst') {
          const v = outMoov[b.start + b.hdr];
          const n = outMoov.readUInt32BE(b.start + b.hdr + 4);
          let p = b.start + b.hdr + 8;
          const dur = Math.round(newDuration * movieTimescale);
          for (let i = 0; i < n; i++) {
            if (v === 1) { outMoov.writeBigUInt64BE(BigInt(dur), p); p += 20; }
            else { outMoov.writeUInt32BE(dur, p); p += 12; }
          }
        } else if (CONTAINERS.has(b.type)) {
          patch(b.start + b.hdr, b.start + b.size);
        }
      }
    };
    patch(0, outMoov.length);

    // 只把新的 moov 写回原位置
    fs.writeSync(fd, outMoov, 0, outMoov.length, loc.offset);
    return { fixed: true, oldDuration, newDuration };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { fixM4aTimeline };
