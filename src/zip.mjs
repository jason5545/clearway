import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

/** 讀取 ZIP central directory，以 UTF-8 解碼檔名；支援 stored 與 deflate。 */
export function readZipEntries(source) {
  const zip = Buffer.isBuffer(source) ? source : readFileSync(source);
  let eocd = -1;
  const earliest = Math.max(0, zip.length - 22 - 0xffff);
  for (let i = zip.length - 22; i >= earliest; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ZIP end record not found');
  if (zip.readUInt16LE(eocd + 4) !== 0 || zip.readUInt16LE(eocd + 6) !== 0) throw new Error('multi-disk ZIP is not supported');
  const entriesOnDisk = zip.readUInt16LE(eocd + 8), entryCount = zip.readUInt16LE(eocd + 10);
  if (entriesOnDisk !== entryCount || entryCount === 0xffff) throw new Error('ZIP64 or split archive is not supported');
  let offset = zip.readUInt32LE(eocd + 16);
  const output = [];
  for (let i = 0; i < entryCount; i++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error(`invalid ZIP central directory entry ${i}`);
    const flags = zip.readUInt16LE(offset + 8), method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20), uncompressedSize = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28), extraLength = zip.readUInt16LE(offset + 30), commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (flags & 1) throw new Error(`encrypted ZIP entry is not supported: ${name}`);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) throw new Error(`ZIP64 entry is not supported: ${name}`);
    if (zip.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`invalid local ZIP header: ${name}`);
    const localNameLength = zip.readUInt16LE(localOffset + 26), localExtraLength = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = zip.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? Buffer.from(compressed) : method === 8 ? inflateRawSync(compressed) : null;
    if (!data) throw new Error(`unsupported ZIP compression method ${method}: ${name}`);
    if (data.length !== uncompressedSize) throw new Error(`ZIP size mismatch for ${name}`);
    output.push({ name, data });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return output;
}

/** 只解析檔名以 `_WGS84.geojson` 結尾的 GeoJSON。 */
export function readWgs84GeoJsonEntries(source) {
  return readZipEntries(source)
    .filter(({ name }) => name.replaceAll('\\', '/').endsWith('_WGS84.geojson'))
    .map(({ name, data }) => ({ name, geojson: JSON.parse(data.toString('utf8')) }));
}
