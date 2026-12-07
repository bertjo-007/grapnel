import type { Block, Extracted } from '../types';
import { decodeXml } from '../xml';
import { extractXlsx } from './xlsx';

/**
 * Liest alte Excel-Dateien (.xls). Drei Fälle kommen vor:
 * - echtes Excel 97-2003: ein OLE-Container (Compound File) mit dem BIFF8-Strom «Workbook»
 *   (oder BIFF5 «Book»), hier ohne Bibliothek gelesen;
 * - eine umbenannte XLSX-Datei (ZIP);
 * - eine HTML-Tabelle oder Excel-2003-XML, wie sie viele Webseiten als «.xls» ausgeben.
 * Ergebnis wie bei XLSX: pro Tabellenzeile ein Block mit Zellen; Formatierung nur «fett».
 */

const CFB_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const END_OF_CHAIN = 0xfffffffe;
const FREE = 0xffffffff;

export async function extractXls(data: ArrayBuffer | Uint8Array, fileName: string): Promise<Extracted> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return { ...(await extractXlsx(bytes, fileName)), format: 'xls' };
  if (CFB_SIGNATURE.every((b, i) => bytes[i] === b)) return fromBiff(bytes, fileName);
  const text = new TextDecoder('utf-8').decode(bytes.subarray(0, Math.min(bytes.length, 4 << 20)));
  if (/<table[\s>]/i.test(text) || /<Workbook[\s>]/.test(text)) return fromMarkup(text, fileName);
  throw new Error('xls-invalid');
}

// ---------- OLE-Container (Compound File Binary) ----------

function readCfbStream(bytes: Uint8Array, names: string[]): Uint8Array {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (o: number) => dv.getUint32(o, true);
  const sectorSize = 1 << dv.getUint16(0x1e, true);
  const miniSize = 1 << dv.getUint16(0x20, true);
  // Der Kopf belegt den ersten Sektor (bei 4096-Byte-Sektoren aufgefüllt).
  const offset = (id: number) => (id + 1) * sectorSize;
  const perSector = sectorSize / 4;

  // FAT-Sektoren: 109 im Kopf, weitere über die DIFAT-Kette.
  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i++) {
    const id = u32(0x4c + i * 4);
    if (id !== FREE && id !== END_OF_CHAIN) fatSectors.push(id);
  }
  let difat = u32(0x44);
  for (let guard = 0; difat !== END_OF_CHAIN && difat !== FREE && guard < 1 << 16; guard++) {
    const base = offset(difat);
    for (let i = 0; i < perSector - 1; i++) {
      const id = u32(base + i * 4);
      if (id !== FREE && id !== END_OF_CHAIN) fatSectors.push(id);
    }
    difat = u32(base + (perSector - 1) * 4);
  }
  const fat = new Uint32Array(fatSectors.length * perSector);
  fatSectors.forEach((s, k) => {
    const base = offset(s);
    for (let i = 0; i < perSector; i++) fat[k * perSector + i] = u32(base + i * 4);
  });

  const chain = (start: number, table: Uint32Array): number[] => {
    const out: number[] = [];
    for (let id = start; id !== END_OF_CHAIN && id < table.length && out.length <= table.length; id = table[id]) out.push(id);
    return out;
  };
  const readBig = (start: number, size: number): Uint8Array => {
    const out = new Uint8Array(size);
    let pos = 0;
    for (const id of chain(start, fat)) {
      if (pos >= size) break;
      const base = offset(id);
      const n = Math.min(sectorSize, size - pos, bytes.length - base);
      if (n <= 0) break;
      out.set(bytes.subarray(base, base + n), pos);
      pos += n;
    }
    return out;
  };

  // Verzeichnis
  const dirStart = u32(0x30);
  const dirIds = chain(dirStart, fat);
  const dir = readBig(dirStart, dirIds.length * sectorSize);
  const ddv = new DataView(dir.buffer);
  type Entry = { name: string; type: number; start: number; size: number };
  const entries: Entry[] = [];
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    const len = ddv.getUint16(o + 0x40, true);
    let name = '';
    for (let i = 0; i + 2 < len && i < 64; i += 2) name += String.fromCharCode(ddv.getUint16(o + i, true));
    entries.push({ name, type: dir[o + 0x42], start: ddv.getUint32(o + 0x74, true), size: ddv.getUint32(o + 0x78, true) });
  }
  const root = entries.find((e) => e.type === 5);
  const entry = entries.find((e) => e.type === 2 && names.includes(e.name.toLowerCase()));
  if (!entry) throw new Error('xls-no-workbook');

  if (entry.size >= u32(0x38) || !root) return readBig(entry.start, entry.size);
  // Kleine Ströme liegen im Mini-Strom des Wurzeleintrags.
  const miniStream = readBig(root.start, root.size);
  const miniFatStart = u32(0x3c);
  const miniFatIds = chain(miniFatStart, fat);
  const miniFatBytes = readBig(miniFatStart, miniFatIds.length * sectorSize);
  const miniFat = new Uint32Array(miniFatBytes.buffer, 0, miniFatBytes.length / 4);
  const out = new Uint8Array(entry.size);
  let pos = 0;
  for (const id of chain(entry.start, miniFat)) {
    const n = Math.min(miniSize, entry.size - pos);
    out.set(miniStream.subarray(id * miniSize, id * miniSize + n), pos);
    pos += n;
    if (pos >= entry.size) break;
  }
  return out;
}

// ---------- BIFF5/BIFF8 ----------

interface Rec {
  type: number;
  data: Uint8Array;
  /** Position im Strom (für die Sprünge zu den Tabellenblättern). */
  pos: number;
}

function records(stream: Uint8Array): Rec[] {
  const out: Rec[] = [];
  const dv = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  for (let pos = 0; pos + 4 <= stream.length; ) {
    const type = dv.getUint16(pos, true);
    const len = dv.getUint16(pos + 2, true);
    out.push({ type, data: stream.subarray(pos + 4, Math.min(stream.length, pos + 4 + len)), pos });
    pos += 4 + len;
  }
  return out;
}

const latin1 = (b: Uint8Array) => {
  let s = '';
  for (const c of b) s += String.fromCharCode(c);
  return s;
};

function decoderFor(codepage: number): (b: Uint8Array) => string {
  const label = codepage === 1200 ? 'utf-16le' : codepage === 65001 ? 'utf-8' : codepage >= 1250 && codepage <= 1258 ? `windows-${codepage}` : codepage === 10000 ? 'macintosh' : 'windows-1252';
  try {
    const d = new TextDecoder(label);
    return (b) => d.decode(b);
  } catch {
    return latin1;
  }
}

const utf16 = (b: Uint8Array, at: number, chars: number) => {
  let s = '';
  for (let i = 0; i < chars; i++) s += String.fromCharCode(b[at + i * 2] | (b[at + i * 2 + 1] << 8));
  return s;
};

/**
 * Liest die gemeinsame Zeichenkettentabelle (SST). Zeichenketten dürfen über CONTINUE-Datensätze
 * laufen; beim Wechsel mitten in den Zeichen steht im neuen Datensatz erneut ein Flag-Byte,
 * das angibt, ob die Fortsetzung 8 oder 16 Bit pro Zeichen hat.
 */
function readSst(parts: Uint8Array[]): string[] {
  let p = 0;
  let o = 8; // cstTotal, cstUnique
  const need = () => {
    while (p < parts.length && o >= parts[p].length) {
      p++;
      o = 0;
    }
    return p < parts.length;
  };
  const byte = () => (need() ? parts[p][o++] : 0);
  const u16 = () => byte() | (byte() << 8);
  const u32 = () => (u16() | (u16() << 16)) >>> 0;
  const skip = (n: number) => {
    while (n > 0 && need()) {
      const k = Math.min(n, parts[p].length - o);
      o += k;
      n -= k;
    }
  };
  const total = parts[0] && parts[0].length >= 8 ? new DataView(parts[0].buffer, parts[0].byteOffset).getUint32(4, true) : 0;
  const out: string[] = [];
  for (let n = 0; n < total && need(); n++) {
    const cch = u16();
    let flags = byte();
    const rich = flags & 0x08 ? u16() : 0;
    const ext = flags & 0x04 ? u32() : 0;
    let s = '';
    let left = cch;
    // Zeichen lesen; reicht der Datensatz nicht, folgt im nächsten ein neues Flag-Byte.
    while (p < parts.length) {
      const wide = (flags & 0x01) !== 0;
      const take = Math.min(left, Math.floor((parts[p].length - o) / (wide ? 2 : 1)));
      s += wide ? utf16(parts[p], o, take) : latin1(parts[p].subarray(o, o + take));
      o += take * (wide ? 2 : 1);
      left -= take;
      if (left === 0) break;
      p++;
      o = 0;
      if (p >= parts.length) break;
      flags = parts[p][o++];
    }
    skip(rich * 4 + ext);
    out.push(s);
  }
  return out;
}

function fromBiff(bytes: Uint8Array, fileName: string): Extracted {
  const stream = readCfbStream(bytes, ['workbook', 'book']);
  const recs = records(stream);
  const bof = recs[0];
  if (!bof || (bof.type & 0xff) !== 0x09) throw new Error('xls-invalid');
  const biff8 = new DataView(bof.data.buffer, bof.data.byteOffset).getUint16(0, true) === 0x0600;
  let decode8 = decoderFor(1252);
  const fonts: boolean[] = [];
  const xfBold: boolean[] = [];
  const sheets: { name: string; pos: number }[] = [];
  let sst: string[] = [];

  // Arbeitsmappen-Teil bis zum ersten EOF
  let i = 1;
  for (; i < recs.length && recs[i].type !== 0x000a; i++) {
    const r = recs[i];
    const dv = new DataView(r.data.buffer, r.data.byteOffset, r.data.byteLength);
    switch (r.type) {
      case 0x002f:
        throw new Error('xls-encrypted');
      case 0x0042:
        decode8 = decoderFor(dv.getUint16(0, true));
        break;
      case 0x0031:
        fonts.push(r.data.length >= 8 && dv.getUint16(6, true) >= 700);
        break;
      case 0x00e0: {
        const ifnt = dv.getUint16(0, true);
        xfBold.push(fonts[ifnt >= 4 ? ifnt - 1 : ifnt] ?? false);
        break;
      }
      case 0x0085: {
        const pos = dv.getUint32(0, true);
        const kind = r.data[5];
        if (kind !== 0) break; // nur Arbeitsblätter, keine Diagramme oder Makros
        const cch = r.data[6];
        const name = biff8 ? (r.data[7] & 1 ? utf16(r.data, 8, cch) : latin1(r.data.subarray(8, 8 + cch))) : decode8(r.data.subarray(7, 7 + cch));
        sheets.push({ name, pos });
        break;
      }
      case 0x00fc: {
        const parts = [r.data];
        for (let k = i + 1; k < recs.length && recs[k].type === 0x003c; k++) parts.push(recs[k].data);
        sst = readSst(parts);
        break;
      }
    }
  }

  const readString = (d: Uint8Array, at: number): string => {
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const cch = dv.getUint16(at, true);
    if (!biff8) return decode8(d.subarray(at + 2, at + 2 + cch));
    const flags = d[at + 2];
    let p = at + 3;
    if (flags & 0x08) p += 2;
    if (flags & 0x04) p += 4;
    return flags & 1 ? utf16(d, p, cch) : latin1(d.subarray(p, p + cch));
  };
  const num = (v: number) => (Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(12))));
  const rk = (v: number) => {
    let n: number;
    if (v & 0x02) n = v >> 2;
    else {
      const buf = new DataView(new ArrayBuffer(8));
      buf.setUint32(4, v & 0xfffffffc, true);
      n = buf.getFloat64(0, true);
    }
    return v & 0x01 ? n / 100 : n;
  };

  const byPos = new Map(recs.map((r, k) => [r.pos, k]));
  const out: { name: string; blocks: Block[] }[] = [];
  for (const sheet of sheets) {
    const start = byPos.get(sheet.pos);
    if (start === undefined) continue;
    const rows = new Map<number, { cells: string[]; bold: boolean[] }>();
    const put = (row: number, col: number, value: string, xf: number) => {
      if (col > 255) return;
      const r = rows.get(row) ?? { cells: [], bold: [] };
      while (r.cells.length < col) r.cells.push('');
      r.cells[col] = value;
      r.bold[col] = xfBold[xf] ?? false;
      rows.set(row, r);
    };
    let pendingFormula: { row: number; col: number; xf: number } | null = null;
    for (let k = start + 1; k < recs.length && recs[k].type !== 0x000a; k++) {
      const { type, data } = recs[k];
      if (data.length < 6 && type !== 0x0207) continue;
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const row = data.length >= 6 ? dv.getUint16(0, true) : 0;
      const col = data.length >= 6 ? dv.getUint16(2, true) : 0;
      const xf = data.length >= 6 ? dv.getUint16(4, true) : 0;
      switch (type) {
        case 0x00fd:
          put(row, col, sst[dv.getUint32(6, true)] ?? '', xf);
          break;
        case 0x0204:
        case 0x00d6:
          put(row, col, readString(data, 6), xf);
          break;
        case 0x0203:
          put(row, col, num(dv.getFloat64(6, true)), xf);
          break;
        case 0x027e:
          put(row, col, num(rk(dv.getUint32(6, true))), xf);
          break;
        case 0x00bd: {
          const last = dv.getUint16(data.length - 2, true);
          for (let c = col, p = 4; c <= last && p + 6 <= data.length - 2; c++, p += 6) put(row, c, num(rk(dv.getUint32(p + 2, true))), dv.getUint16(p, true));
          break;
        }
        case 0x0205:
          if (data[7] === 0) put(row, col, data[6] ? 'TRUE' : 'FALSE', xf);
          break;
        case 0x0006: {
          if (dv.getUint16(12, true) !== 0xffff) put(row, col, num(dv.getFloat64(6, true)), xf);
          else if (data[6] === 0) pendingFormula = { row, col, xf };
          else if (data[6] === 1) put(row, col, data[8] ? 'TRUE' : 'FALSE', xf);
          break;
        }
        case 0x0207:
          if (pendingFormula) put(pendingFormula.row, pendingFormula.col, readString(data, 0), pendingFormula.xf);
          pendingFormula = null;
          break;
      }
    }
    const blocks: Block[] = [];
    for (const [r, { cells, bold }] of [...rows].sort((a, b) => a[0] - b[0])) {
      if (!cells.some((c) => c.trim())) continue;
      const filled = cells.map((c, k) => [c, bold[k]] as const).filter(([c]) => c.trim());
      blocks.push({ text: cells.join('\t'), cells, source: String(r + 1), bold: filled.length > 0 && filled.every(([, b]) => b) });
    }
    out.push({ name: sheet.name, blocks });
  }
  return finish(out, fileName);
}

// ---------- HTML-Tabelle oder Excel-2003-XML ----------

function fromMarkup(text: string, fileName: string): Extracted {
  const strip = (s: string) => decodeXml(s.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/[ \t ]+/g, ' ').trim();
  const sheets: { name: string; blocks: Block[] }[] = [];
  if (/<Workbook[\s>]/.test(text)) {
    for (const ws of text.matchAll(/<(?:ss:)?Worksheet\b([^>]*)>([\s\S]*?)<\/(?:ss:)?Worksheet>/g)) {
      const name = ws[1].match(/Name="([^"]*)"/)?.[1] ?? `Sheet ${sheets.length + 1}`;
      const blocks: Block[] = [];
      let r = 0;
      for (const row of ws[2].matchAll(/<(?:ss:)?Row\b([^>]*)>([\s\S]*?)<\/(?:ss:)?Row>/g)) {
        const at = row[1].match(/Index="(\d+)"/);
        r = at ? Number(at[1]) : r + 1;
        const cells: string[] = [];
        for (const cell of row[2].matchAll(/<(?:ss:)?Cell\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:ss:)?Cell>)/g)) {
          const idx = cell[1].match(/Index="(\d+)"/);
          if (idx) while (cells.length < Number(idx[1]) - 1) cells.push('');
          cells.push(strip(cell[2] ?? ''));
        }
        if (cells.some((c) => c)) blocks.push({ text: cells.join('\t'), cells, source: String(r) });
      }
      sheets.push({ name: decodeXml(name), blocks });
    }
  } else {
    let n = 0;
    for (const table of text.matchAll(/<table\b[\s\S]*?<\/table>/gi)) {
      const blocks: Block[] = [];
      let r = 0;
      for (const row of table[0].matchAll(/<tr\b[\s\S]*?<\/tr>/gi)) {
        r++;
        const cells = Array.from(row[0].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)).map((c) => strip(c[1]));
        const bold = /<(b|strong|th)\b/i.test(row[0]);
        if (cells.some((c) => c)) blocks.push({ text: cells.join('\t'), cells, source: String(r), bold });
      }
      sheets.push({ name: `Tabelle ${++n}`, blocks });
    }
  }
  return finish(sheets, fileName);
}

function finish(sheets: { name: string; blocks: Block[] }[], fileName: string): Extracted {
  const first = sheets.find((s) => s.blocks.length > 0) ?? sheets[0];
  const used = sheets.filter((s) => s.blocks.length > 0);
  // Ein einziges benanntes Blatt («1 Persönlichkeit») ist ein guter Vorschlag für den Set-Namen.
  const title = used.length === 1 && !/^(sheet|tabelle|blatt|feuil|foglio|hoja)\s*\d*$/i.test(used[0].name.trim()) ? used[0].name.trim() : undefined;
  return { format: 'xls', fileName, unit: 'row', blocks: first?.blocks ?? [], sheets, warnings: [], ...(title ? { title } : {}) };
}
