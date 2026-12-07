import type { Block, ColumnMapping, Extracted, Structure } from './types';

/** Trennzeichen zur Auswahl. Reihenfolge = Vorrang bei der automatischen Erkennung. */
export const DELIMITERS: { value: string; label: string }[] = [
  { value: '\t', label: 'Tab' },
  { value: ';', label: ';' },
  { value: ' - ', label: '-' },
  { value: ' = ', label: '=' },
  { value: ':', label: ':' },
  { value: ',', label: ',' },
];

/** Trennzeichen, die auch im normalen Text vorkommen: dort nur am ersten Vorkommen trennen. */
export const SOFT_DELIMITERS = new Set([';', ',', ' - ', ':', ' = ']);

const HEADERS: Record<keyof ColumnMapping, string[]> = {
  front: ['front', 'vorderseite', 'begriff', 'term', 'wort', 'word', 'question', 'frage', 'français', 'francais', 'french', 'französisch', 'vokabel', 'fremdsprache', 'english', 'englisch', 'italiano', 'italienisch', 'español', 'spanisch'],
  back: ['back', 'rückseite', 'rueckseite', 'definition', 'bedeutung', 'meaning', 'answer', 'antwort', 'deutsch', 'german', 'übersetzung', 'uebersetzung', 'translation'],
  example: ['example', 'examples', 'beispiel', 'beispiele', 'beispielsatz', 'beispielsätze', 'exemple', 'exemples', 'sentence', 'satz'],
  explanation: ['explanation', 'erklärung', 'erklaerung', 'info', 'zusatz', 'zusatzinfo', 'hinweis', 'hinweise', 'bemerkung', 'bemerkungen', 'anmerkung', 'anmerkungen', 'remarque', 'remarques', 'remarks', 'grammatik'],
  tags: ['tags', 'tag', 'schlagwörter', 'kategorie', 'category'],
  notes: ['notes', 'notizen', 'notiz', 'note', 'wortart', 'wortarten', 'part of speech', 'nature'],
  answers: ['answers', 'varianten', 'akzeptierte antworten', 'alternatives', 'extra answers'],
  frontAnswers: ['front_answers', 'front answers', 'varianten vorderseite'],
  difficult: ['difficult', 'schwierig'],
  important: ['important', 'wichtig'],
};

export function emptyMapping(): ColumnMapping {
  return { front: 0, back: 1, example: 2, explanation: 3, tags: null, notes: null, answers: null, frontAnswers: null, difficult: null, important: null };
}

/** Erkennt eine Kopfzeile und leitet daraus die Spaltenzuordnung ab. */
export function detectHeader(cells: string[], columnCount: number): { mapping: ColumnMapping; isHeader: boolean } {
  const norm = cells.map((c) => c.trim().toLowerCase());
  const found: Partial<Record<keyof ColumnMapping, number>> = {};
  let hits = 0;
  norm.forEach((c, i) => {
    for (const key of Object.keys(HEADERS) as (keyof ColumnMapping)[]) {
      if (found[key] === undefined && HEADERS[key].includes(c)) {
        found[key] = i;
        hits++;
        break;
      }
    }
  });
  if (hits >= 2 && found.front !== undefined && found.back !== undefined) {
    return {
      isHeader: true,
      mapping: {
        front: found.front,
        back: found.back,
        example: found.example ?? null,
        explanation: found.explanation ?? null,
        tags: found.tags ?? null,
        notes: found.notes ?? null,
        answers: found.answers ?? null,
        frontAnswers: found.frontAnswers ?? null,
        difficult: found.difficult ?? null,
        important: found.important ?? null,
      },
    };
  }
  const m = emptyMapping();
  if (columnCount < 4) m.explanation = null;
  if (columnCount < 3) m.example = null;
  return { isHeader: false, mapping: m };
}

function occurrences(line: string, d: string): number {
  let n = 0;
  let i = line.indexOf(d);
  while (i >= 0) {
    n++;
    i = line.indexOf(d, i + d.length);
  }
  return n;
}

/** Ein Trennzeichen gilt, wenn es in fast allen Zeilen vorkommt (Komma: in praktisch allen genau einmal). */
export function detectDelimiter(lines: string[]): string | null {
  const content = lines.filter((l) => l.trim());
  if (content.length === 0) return null;
  for (const { value } of DELIMITERS) {
    const share =
      value === ','
        ? content.filter((l) => occurrences(l, value) === 1).length / content.length
        : content.filter((l) => occurrences(l, value) >= 1).length / content.length;
    if (share >= (value === ',' ? 0.9 : 0.7)) return value;
  }
  return null;
}

/** Zahlen, Seitenangaben («15-18»), Kürzel wie «T1»: kein Vokabeltext. */
const NOT_TEXT = /^(?:[\d\s.,:;+\-–/()%]*|[A-Z]\d{1,3})$/;
const isText = (c: string | undefined) => !!c && c.trim() !== '' && !NOT_TEXT.test(c.trim());
/** Nummerierte Überschrift: «1   Persönlichkeit», «1.3  Aussehen», «1.3.2 Bekleidung». */
export const SECTION_HEADING = /^\d+(?:\.\d+)*\.?\s+\S/;

/**
 * Überschriftenzeile in einer Tabelle: Text in der Vorderseiten-Spalte, keine echte Rückseite
 * (leer oder nur Seitenzahlen), und die Zeile ist nummeriert oder fett.
 */
export function isSectionRow(cells: string[], m: ColumnMapping, bold?: boolean): boolean {
  const front = (cells[m.front] ?? '').trim();
  const back = (cells[m.back] ?? '').trim();
  if (!front || isText(back)) return false;
  return SECTION_HEADING.test(front) || !!bold;
}

/**
 * Spaltenzuordnung für Tabellen. Eine echte Kopfzeile («Französisch | Deutsch») hat Vorrang.
 * Sonst entscheidet der Inhalt: Vorder- und Rückseite sind die beiden Spalten, in denen am
 * häufigsten Text paarweise steht (nicht einfach A und B; Listen beginnen oft mit Nummern-
 * oder Kapitelspalten). Weitere Spalten werden über Stichwörter in den ersten Zeilen
 * («Remarques», «Beispiele») oder ihren Inhalt (wenige kurze Werte wie «n.», «v.»: Wortart
 * als Notiz) zugeordnet.
 */
export function inferColumns(blocks: Block[]): Extract<Structure, { kind: 'columns' }> {
  const table = blocks.filter((b) => b.cells && b.cells.length >= 2);
  const columnCount = Math.max(2, ...table.map((b) => b.cells!.length));
  for (const b of table.slice(0, 6)) {
    const det = detectHeader(b.cells!, columnCount);
    if (det.isHeader) return { kind: 'columns', mapping: det.mapping, hasHeader: true, headerSource: b.source, sections: hasSections(table, det.mapping) };
  }

  // Zeile mit Stichwörtern für Zusatzspalten (ohne Vorder-/Rückseite), z. B. «Remarques | Exemples».
  const extraKeys = ['example', 'explanation', 'tags', 'notes'] as const;
  let keywordRow: Block | null = null;
  const keyed = new Map<number, (typeof extraKeys)[number]>();
  for (const b of table.slice(0, 6)) {
    const found = new Map<number, (typeof extraKeys)[number]>();
    b.cells!.forEach((c, i) => {
      const k = extraKeys.find((key) => HEADERS[key].includes(c.trim().toLowerCase()));
      if (k && ![...found.values()].includes(k)) found.set(i, k);
    });
    if (found.size > 0) {
      keywordRow = b;
      found.forEach((k, i) => keyed.set(i, k));
      break;
    }
  }

  const pairRows = table.filter((b) => b !== keywordRow && b.cells!.filter(isText).length >= 2);
  const count = new Array<number>(columnCount).fill(0);
  for (const b of pairRows) b.cells!.forEach((c, i) => isText(c) && count[i]++);
  const ranked = count.map((n, i) => [n, i] as const).filter(([n, i]) => n > 0 && !keyed.has(i)).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  if (ranked.length < 2) {
    const { mapping, isHeader } = detectHeader(table[0]?.cells ?? [], columnCount);
    return { kind: 'columns', mapping, hasHeader: isHeader };
  }
  const [front, back] = [ranked[0][1], ranked[1][1]].sort((a, b) => a - b);
  const mapping: ColumnMapping = { front, back, example: null, explanation: null, tags: null, notes: null, answers: null, frontAnswers: null, difficult: null, important: null };
  keyed.forEach((k, i) => {
    if (i !== front && i !== back && mapping[k] === null) mapping[k] = i;
  });
  const used = new Set([front, back, ...keyed.keys()]);
  for (const [n, i] of ranked.slice(2).sort((a, b) => a[1] - b[1])) {
    if (used.has(i) || n < Math.max(2, pairRows.length * 0.05)) continue;
    const values = pairRows.map((b) => b.cells![i]?.trim() ?? '').filter(Boolean);
    const distinct = new Set(values).size;
    const avg = values.reduce((s, v) => s + v.length, 0) / Math.max(1, values.length);
    if (mapping.notes === null && distinct <= 15 && avg <= 8) mapping.notes = i;
    else if (mapping.explanation === null) mapping.explanation = i;
    else if (mapping.example === null) mapping.example = i;
    else continue;
    used.add(i);
  }
  return { kind: 'columns', mapping, hasHeader: !!keywordRow, ...(keywordRow ? { headerSource: keywordRow.source } : {}), sections: hasSections(table, mapping) };
}

function hasSections(table: Block[], m: ColumnMapping): boolean {
  return table.filter((b) => SECTION_HEADING.test((b.cells![m.front] ?? '').trim()) && isSectionRow(b.cells!, m, b.bold)).length >= 2;
}

export function detectStructure(ex: Extracted): Structure {
  if (ex.cards) return { kind: 'cards' };
  const withCells = ex.blocks.filter((b) => b.cells && b.cells.length >= 2);
  if (withCells.length >= Math.max(2, ex.blocks.filter((b) => b.text.trim()).length * 0.5)) return inferColumns(ex.blocks);
  const lines = ex.blocks.filter((b) => !b.heading && !b.bold).map((b) => b.text);
  const delimiter = detectDelimiter(lines);
  if (delimiter) return { kind: 'delimited', delimiter };
  const blank = ex.blocks.filter((b) => !b.text.trim()).length;
  if (blank >= ex.blocks.length * 0.2 && blank >= 2) {
    // Gruppen getrennt durch Leerzeilen, meist 2 bis 4 Zeilen lang.
    const sizes: number[] = [];
    let cur = 0;
    for (const b of ex.blocks) {
      if (b.text.trim()) cur++;
      else if (cur) {
        sizes.push(cur);
        cur = 0;
      }
    }
    if (cur) sizes.push(cur);
    const fitting = sizes.filter((s) => s >= 2 && s <= 4).length;
    if (sizes.length >= 2 && fitting >= sizes.length * 0.6) return { kind: 'blocks' };
  }
  return { kind: 'alternating' };
}
