// Import einer alten Excel-Datei (.xls) über die Oberfläche: Vorschau, Set-Name, Schlagwörter
// aus den Überschriften, Übernehmen und Nachzählen.
import { existsSync } from 'node:fs';
import { BASE, launch, shot, sleep, watch } from './lib.mjs';

const FILE = process.env.XLS_FILE ?? 'C:/Users/bertj/OneDrive/Documents/BM/Französisch/3 Semester/01+Persoenlichkeit.xls';
const fallback = 'tests/fixtures/langenscheidt-19.xls';
const file = existsSync(FILE) ? FILE : fallback;

const browser = await launch();
const errors = [];
const page = await browser.newPage();
watch(page, errors);
await page.setViewport({ width: 1280, height: 900 });
await page.goto(`${BASE}/import`, { waitUntil: 'load' });
await page.waitForSelector('input[type=file]');
await (await page.$('input[type=file]')).uploadFile(file);
await page.waitForSelector('.preview-row', { timeout: 20000 });
await sleep(600);

console.log('Datei:', file.split('/').pop());
console.log('Struktur:', await page.$eval('.seg[aria-label="Aufbau"] [aria-pressed="true"], .seg [aria-pressed="true"]', (e) => e.textContent).catch(() => '?'));
console.log('Spalten:', await page.$$eval('.mapping-grid select', (els) => els.map((s) => `${s.closest('.field')?.querySelector('.field-label')?.textContent}=${s.selectedOptions[0]?.textContent}`).join(', ')));
console.log('Schalter:', await page.$$eval('.switch-row', (els) => els.map((e) => `${e.querySelector('.switch-text')?.textContent?.slice(0, 40)}: ${e.querySelector('.switch')?.getAttribute('aria-checked')}`).join(' | ')));
console.log('Set-Name:', await page.$eval('#' + (await page.$eval('input.input', (e) => e.id)), (e) => e.value).catch(() => '?'));
console.log('Zähler:', (await page.$eval('.commit-bar', (e) => e.textContent))?.replace(/\s+/g, ' '));
const sample = await page.$$eval('.preview-row', (rows) =>
  rows.slice(0, 8).map((r) => {
    const inputs = r.querySelectorAll('input.input-sm');
    return inputs.length ? `${inputs[0].value} = ${inputs[1].value}` : `[${r.querySelector('.unassigned-text')?.textContent}]`;
  }),
);
console.log('Vorschau:', sample.join(' | '));
await shot(page, 'xls-preview');
await page.click('.commit-bar .btn-primary');
await page.waitForSelector('.callout.success, .callout.danger', { timeout: 20000 });
console.log('Ergebnis:', (await page.$eval('.callout', (e) => e.textContent))?.replace(/\s+/g, ' '));
const check = await page.evaluate(async () => {
  const { db } = await import('/src/core/db/db.ts');
  const set = (await db.sets.toArray())[0];
  const cards = await db.cards.where('setId').equals(set.id).sortBy('position');
  const tags = new Set(cards.flatMap((c) => c.tags));
  return { title: set.title, front: set.frontLang, back: set.backLang, cards: cards.length, tags: tags.size, first: cards[0], withInfo: cards.filter((c) => c.explanation).length };
});
console.log('Gespeichert:', JSON.stringify({ ...check, first: [check.first.front, check.first.back, check.first.explanation, check.first.notes, check.first.tags.join('/')] }));
console.log('Fehler:', errors.length ? errors.join('\n') : 'keine');
await browser.close();
