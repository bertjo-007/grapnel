import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { detectStructure } from '../src/core/import/detect';
import { extractBytes, kindOf } from '../src/core/import/extract';
import { extractXls } from '../src/core/import/extract/xls';
import { annotateRows, buildRows } from '../src/core/import/rows';
import type { Extracted, ImportedCard } from '../src/core/import/types';

/**
 * Alte Excel-Dateien (.xls). Massstab für die Langenscheidt-Listen ist die frühere Umwandlung
 * mit xlrd (public/startsets/langenscheidt.json): Der Import muss Karte für Karte dasselbe liefern.
 */

const START = JSON.parse(readFileSync('public/startsets/langenscheidt.json', 'utf8')) as { sets: { set: { title: string }; cards: ImportedCard[] }[] };
const JOSHUA = 'C:/Users/bertj/OneDrive/Documents/BM/Französisch/3 Semester';

function cardsOf(ex: Extracted) {
  const st = detectStructure(ex);
  const rows = annotateRows(buildRows(ex, st, { front: 'fr', back: 'de' }), 'new').filter((r) => !r.unassigned);
  return { st, cards: rows.map((r) => ({ front: r.front, back: r.back, explanation: r.explanation, notes: r.notes, tags: r.tags })) };
}

const expected = (chapter: number) => {
  const set = START.sets.find((s) => s.set.title.startsWith(String(chapter).padStart(2, '0')))!;
  return set.cards.map((c) => ({ front: c.front, back: c.back, explanation: c.explanation ?? '', notes: c.notes ?? '', tags: c.tags ?? [] }));
};

describe('XLS: Langenscheidt-Grundwortschatz', () => {
  it('liest Kapitel 19 genau wie die xlrd-Umwandlung', async () => {
    const file = readFileSync('tests/fixtures/langenscheidt-19.xls');
    const ex = await extractBytes(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer, '19+Zahlen+Masseinheiten.xls');
    expect(ex.format).toBe('xls');
    expect(ex.title).toBe('19 Zahlen, Masseinheiten');
    const { st, cards } = cardsOf(ex);
    // Spalte D Französisch, E Deutsch, F Wortart (Notiz), G Bemerkungen (Info), H Beispiele
    expect(st).toMatchObject({ kind: 'columns', mapping: { front: 3, back: 4, notes: 5, explanation: 6, example: 7 }, sections: true });
    expect(cards).toEqual(expected(19));
    expect(cards).toHaveLength(122);
    expect(cards[0]).toEqual({ front: 'zéro', back: 'null', explanation: '', notes: '', tags: ['19.1 Grundzahlen'] });
  });

  const files = existsSync(JOSHUA) ? readdirSync(JOSHUA).filter((f) => f.endsWith('.xls')) : [];
  it.skipIf(files.length === 0)('liest alle Kapitel aus Joshuas Ordner genau wie die xlrd-Umwandlung', async () => {
    let total = 0;
    for (const f of files) {
      const chapter = Number(f.match(/^\d+/)![0]);
      const { cards } = cardsOf(await extractXls(readFileSync(`${JOSHUA}/${f}`), f));
      expect(cards, f).toEqual(expected(chapter));
      total += cards.length;
    }
    expect(total).toBe(1189);
  });
});

describe('XLS: andere Formen', () => {
  it('erkennt .xls an Endung und Dateityp', () => {
    expect(kindOf('Wörter.XLS')).toBe('xls');
    expect(kindOf('download', 'application/vnd.ms-excel')).toBe('xls');
  });

  it('liest eine HTML-Tabelle, die als .xls gespeichert ist', async () => {
    const html = '<html><body><table><tr><th>Nr.</th><th>Englisch</th><th>Deutsch</th></tr><tr><td>1</td><td>the house</td><td>das Haus</td></tr><tr><td>2</td><td>to learn</td><td>lernen &amp; üben</td></tr></table></body></html>';
    const ex = await extractXls(new TextEncoder().encode(html), 'web.xls');
    const { st, cards } = cardsOf(ex);
    expect(st).toMatchObject({ mapping: { front: 1, back: 2 }, hasHeader: true });
    expect(cards.map((c) => [c.front, c.back])).toEqual([
      ['the house', 'das Haus'],
      ['to learn', 'lernen & üben'],
    ]);
  });

  it('liest Excel-2003-XML (SpreadsheetML)', async () => {
    const xml = '<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Vokabeln"><Table><Row><Cell><Data ss:Type="String">la maison</Data></Cell><Cell><Data ss:Type="String">das Haus</Data></Cell></Row><Row><Cell><Data ss:Type="String">le chat</Data></Cell><Cell ss:Index="2"><Data ss:Type="String">die Katze</Data></Cell></Row></Table></Worksheet></Workbook>';
    const ex = await extractXls(new TextEncoder().encode(xml), 'alt.xls');
    expect(ex.title).toBe('Vokabeln');
    expect(cardsOf(ex).cards.map((c) => [c.front, c.back])).toEqual([
      ['la maison', 'das Haus'],
      ['le chat', 'die Katze'],
    ]);
  });

  it('lehnt Dateien ab, die keine Tabelle sind', async () => {
    await expect(extractXls(new TextEncoder().encode('einfach Text'), 'x.xls')).rejects.toThrow('xls-invalid');
  });
});

describe('Spalten nach Inhalt', () => {
  const ex = (rows: string[][]): Extracted => ({ format: 'xlsx', fileName: 'x', unit: 'row', warnings: [], blocks: rows.map((cells, i) => ({ text: cells.join('\t'), cells, source: String(i + 1) })) });

  it('nimmt die Textspalten, nicht die Nummernspalte vorne', () => {
    const { st, cards } = cardsOf(ex([['1', 'la maison', 'das Haus'], ['2', 'le chat', 'die Katze'], ['3', 'le chien', 'der Hund']]));
    expect(st).toMatchObject({ mapping: { front: 1, back: 2 }, hasHeader: false });
    expect(cards).toHaveLength(3);
  });

  it('bleibt bei zwei Spalten wie bisher bei A und B', () => {
    const { st } = cardsOf(ex([['la maison', 'das Haus'], ['le chat', 'die Katze']]));
    expect(st).toMatchObject({ mapping: { front: 0, back: 1, example: null, explanation: null } });
  });

  it('macht nummerierte Überschriften zu Schlagwörtern statt zu Karten', () => {
    const { st, cards } = cardsOf(ex([['1.1  Familie', ''], ['la mère', 'die Mutter'], ['1.2 Schule', ''], ['le livre', 'das Buch']]));
    expect(st).toMatchObject({ sections: true });
    expect(cards).toEqual([
      expect.objectContaining({ front: 'la mère', tags: ['1.1 Familie'] }),
      expect.objectContaining({ front: 'le livre', tags: ['1.2 Schule'] }),
    ]);
  });
});
