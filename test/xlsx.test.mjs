import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildXlsx, crc32, colName, excelDate, sheetName } from '../js/xlsx.js';

// Reads back an uncompressed ZIP: { name: text }, checking each CRC.
function unzip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder();
  const files = {};
  let p = 0;
  while (dv.getUint32(p, true) === 0x04034b50) {
    const crc = dv.getUint32(p + 14, true);
    const size = dv.getUint32(p + 18, true);
    const nameLen = dv.getUint16(p + 26, true);
    const name = dec.decode(bytes.subarray(p + 30, p + 30 + nameLen));
    const data = bytes.subarray(p + 30 + nameLen, p + 30 + nameLen + size);
    assert.equal(crc32(data), crc, `crc of ${name}`);
    files[name] = dec.decode(data);
    p += 30 + nameLen + size;
  }
  const end = bytes.length - 22;
  assert.equal(dv.getUint32(end, true), 0x06054b50);
  assert.equal(dv.getUint16(end + 10, true), Object.keys(files).length);
  assert.equal(dv.getUint32(end + 16, true), p, 'central directory offset');
  return files;
}

test('crc32 matches the standard check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('helpers', () => {
  assert.equal(colName(0), 'A');
  assert.equal(colName(25), 'Z');
  assert.equal(colName(26), 'AA');
  assert.equal(excelDate('2026-01-01'), 46023);
  const used = new Set();
  assert.equal(sheetName('Per/Kategori', used), 'Per Kategori');
  assert.equal(sheetName('per kategori', used), 'per kategori 2');
});

test('a workbook with text, money and dates', () => {
  const files = unzip(buildXlsx([{
    name: 'Transaksi',
    columns: [{ header: 'Tanggal', type: 'date' }, { header: 'Catatan' }, { header: 'Jumlah (Rp)', type: 'money' }],
    rows: [['2026-01-01', 'Gaji <Januari> & bonus', 10_000_000], ['2026-01-02', '', NaN]],
  }]));
  assert.deepEqual(Object.keys(files).sort(), [
    '[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml',
  ]);
  const sheet = files['xl/worksheets/sheet1.xml'];
  assert.match(sheet, /<c r="A2" s="2"><v>46023<\/v><\/c>/);
  assert.match(sheet, /Gaji &lt;Januari&gt; &amp; bonus/);
  assert.match(sheet, /<c r="C2" s="3"><v>10000000<\/v><\/c>/);
  assert.doesNotMatch(sheet, /r="B3"|r="C3"/, 'empty and non-finite cells are left out');
  assert.match(files['xl/workbook.xml'], /<sheet name="Transaksi" sheetId="1" r:id="rId1"\/>/);
});
