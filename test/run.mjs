// Regression tests: runs the userscript in Chromium against small made-up shop pages.
// No real shop, GitHub or ntfy is contacted; every request is answered here.
//   node test/run.mjs [path/to/script.user.js]     (needs the "playwright" package)
import { createRequire } from 'node:module';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)('playwright');

const scriptPath = process.argv[2] || new URL('../supermarket-watchlist.user.js', import.meta.url).pathname;
const SCRIPT = fs.readFileSync(scriptPath, 'utf8');
const NOW = '2026-12-24T12:00:00+01:00';
const MIN = 60 * 1000, HOUR = 60 * MIN;
const ago = (ms) => new Date(new Date(NOW).getTime() - ms).toISOString();

// ---------- made-up shop pages ----------
const ld = (o) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
const ahPage = ({ id = 'wi1', name = 'Product ' + id, price = 4, was, promo, from, to } = {}) => `<!doctype html><title>${name}</title>
  <h1><span data-testid="pdp-hero-product-title">${name}</span></h1>${promo ? `<div data-testid="pdp-hero-shield">${promo}</div>` : ''}
  <div data-testid="pdp-hero-price">${was ? `<span aria-label="van ${was}">${was}</span>` : ''}${price}</div>
  ${ld({ '@type': 'Product', name, offers: { price, validFrom: from, priceValidUntil: to } })}`;
const ahTile = ({ id = 'wi1', price = '4.00', promo } = {}) => `<div role="group" data-testid="product-card-${id}-container" style="width:200px;height:200px">
  <a href="/producten/product/${id}/x">x</a><img alt="Product ${id}"><span data-testid="product-card-current-price">${price}</span>
  ${promo ? `<span data-testid="product-card-promotion-label">${promo}</span>` : ''}</div>`;
const jumboPage = ({ name = 'J', price = '2,00', promo, details = '' } = {}) => `<!doctype html><title>${name}</title><h1 data-testid="product-title">${name}</h1>
  <div data-testid="product-price"><div class="current-price"><span class="screenreader-only">€ ${price}</span></div></div>
  ${promo ? `<div class="promotion-tags">${promo}</div><div class="product-details-promotion">${details}</div>` : ''}`;
const hemaPage = ({ price = 5, extra = '', label = '' } = {}) => `<!doctype html><title>h</title><main><div>${label ? `<div>${label}</div>` : ''}<h1>handdoek</h1>${extra}</div></main>
  ${ld({ '@type': 'Product', name: 'handdoek', offers: { price } })}`;
const URLS = {
  ah: (id) => `https://www.ah.nl/producten/product/${id}/x`,
  jumbo: (id) => `https://www.jumbo.com/producten/x-${id}`,
  hema: (id) => `https://www.hema.nl/x-${id}.html`,
};
const item = (store, id, over = {}) => ({
  key: `${store}:${id}`, store, productId: id, name: `Product ${id}`, url: URLS[store](id), targetPrice: null, watchFor: 'any',
  price: 4, originalPrice: null, promo: null, lowestPrice: 4, history: [], addedAt: ago(48 * HOUR), lastSeenAt: ago(HOUR), lastCheckedAt: ago(HOUR), lastError: null, ...over,
});

// ---------- fake Tampermonkey ----------
const browser = await chromium.launch();
async function open(url, { items = [], settings = {}, pages = {}, ntfyStatus = 200, now = NOW, store = {} } = {}) {
  const context = await browser.newContext({ timezoneId: 'Europe/Amsterdam', locale: 'nl-NL', viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const t = { page, reqs: [], pushes: [], errors: [], ntfyStatus };
  page.on('pageerror', (e) => t.errors.push(e.message));
  const body = (u) => { const v = pages[u.split(/[?#]/)[0]]; return typeof v === 'function' ? v() : v; };
  await page.exposeFunction('__xhr', (o) => {
    if (o.url.startsWith('https://ntfy.sh/')) {
      t.pushes.push({ url: decodeURIComponent(o.url), data: o.data, headers: o.headers });
      return t.ntfyStatus === 0 ? { error: true } : { status: t.ntfyStatus, responseText: '{}' };
    }
    t.reqs.push(o.url);
    const b = body(o.url);
    return b == null ? { status: 404, responseText: '' } : { status: 200, responseText: b };
  });
  await context.route('**/*', (r) => {
    const u = r.request().url();
    if (r.request().resourceType() === 'image') return r.abort();
    if (r.request().resourceType() !== 'document') t.reqs.push(u);
    const b = body(u);
    return b == null ? r.fulfill({ status: 404, body: '' }) : r.fulfill({ contentType: 'text/html; charset=utf-8', body: b });
  });
  const seed = {
    'watchlist.v1': { version: 1, items: Object.fromEntries(items.map((i) => [i.key, i])) },
    'settings.v1': { ntfyTopic: 'test', lastAutoCheck: ago(HOUR), ...settings }, ...store,
  };
  await page.clock.install({ time: new Date(now) });
  await page.goto(url);
  await page.evaluate((seed) => {
    const db = window.__db = JSON.parse(JSON.stringify(seed));
    const listeners = window.__listeners = {};
    window.__cmds = {}; window.__notes = [];
    window.GM_getValue = (k, d) => (k in db ? JSON.parse(JSON.stringify(db[k])) : d);
    window.GM_setValue = (k, v) => { db[k] = JSON.parse(JSON.stringify(v)); };
    window.GM_addValueChangeListener = (k, f) => { listeners[k] = f; };
    window.GM_registerMenuCommand = (n, f) => { window.__cmds[n] = f; };
    window.GM_notification = (o) => { window.__notes.push({ title: o.title, text: o.text }); };
    window.GM_addStyle = (css) => { const s = document.createElement('style'); s.textContent = css; document.head.appendChild(s); };
    window.GM_info = { script: { version: 'test' } };
    window.GM_xmlhttpRequest = (o) => { window.__xhr({ url: o.url, data: o.data, headers: o.headers, method: o.method }).then((r) => (r.error ? o.onerror?.({}) : o.onload?.(r))); };
  }, seed);
  await page.addScriptTag({ content: SCRIPT });
  t.list = () => page.evaluate(() => window.__db['watchlist.v1'].items);
  t.db = (k) => page.evaluate((k) => window.__db[k], k);
  // Let fake time pass in steps, giving the real network round trips a moment in between.
  t.pass = async (ms, step = 5000) => { for (let d = 0; d < ms; d += step) { await page.clock.runFor(Math.min(step, ms - d)); await new Promise((r) => setTimeout(r, 6)); } };
  t.panel = async () => { await page.click('#dw-fab'); await page.waitForSelector('#dw-panel'); };
  t.close = () => context.close();
  return t;
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const BLANK = '<!doctype html><title>t</title><body><p>x</p></body>';
const FEEDLY = { 'https://feedly.com/i': BLANK };
const AHHOME = { 'https://www.ah.nl/': BLANK };

// ---------- deals and dates ----------
test('a promotion whose end date has passed is no longer a deal', async () => {
  const t = await open('https://www.ah.nl/', { pages: AHHOME, now: '2026-12-29T12:00:00+01:00', settings: { autoCheck: false },
    items: [item('ah', 'wi1', { promo: { label: '1+1 gratis', validity: '2026-12-21 t/m 2026-12-27' }, lastAlertKey: '1+1 gratis|4' })] });
  assert.doesNotMatch(await t.page.innerText('#dw-fab'), /deal/);
  await t.close();
});
test('no push for an upcoming promotion that already ended before the browser was opened', async () => {
  const t = await open('https://www.ah.nl/', { pages: AHHOME, now: '2026-12-29T12:00:00+01:00', settings: { autoCheck: false },
    items: [item('ah', 'wi1', { upcoming: { label: '1+1 gratis', validity: '2026-12-21 t/m 2026-12-27', price: 4 } })] });
  await t.pass(10000);
  assert.equal(t.pushes.length, 0);
  await t.close();
});
test('an upcoming promotion that starts today is pushed', async () => {
  const t = await open('https://www.ah.nl/', { pages: AHHOME, settings: { autoCheck: false },
    items: [item('ah', 'wi1', { upcoming: { label: '1+1 gratis', validity: '2026-12-24 t/m 2026-12-27', price: 4 } })] });
  await t.pass(10000);
  assert.equal(t.pushes.length, 1);
  await t.close();
});
test('an upcoming promotion starts in a tab that stays open past midnight', async () => {
  const t = await open('https://feedly.com/i', { pages: FEEDLY, now: '2026-12-24T23:00:00+01:00', settings: { lastAutoCheck: '2026-12-24T21:55:00Z' },
    items: [item('ah', 'wi1', { lastSeenAt: '2026-12-24T21:55:00Z', lastCheckedAt: '2026-12-24T21:55:00Z', upcoming: { label: '1+1 gratis', validity: '2026-12-25 t/m 2026-12-27', price: 4 } })] });
  await t.pass(2 * HOUR, MIN);
  assert.equal(t.pushes.length, 1);
  await t.close();
});
test('Jumbo dates in words: a promotion that starts next week is not a deal yet', async () => {
  const u = URLS.jumbo('1PAK');
  const t = await open('https://feedly.com/i', { settings: { lastAutoCheck: null }, items: [item('jumbo', '1PAK', { lastCheckedAt: null, lastSeenAt: null })],
    pages: { ...FEEDLY, [u]: jumboPage({ promo: '1+1 gratis', details: 'Geldig van wo 30 dec t/m di 5 jan 2027' }) } });
  await t.pass(60000);
  assert.equal(t.pushes.length, 0);
  assert.equal((await t.list())['jumbo:1PAK'].upcoming?.label, '1+1 gratis');
  await t.close();
});
test('seeing the tile of a product keeps the end date of its promotion', async () => {
  const t = await open('https://www.ah.nl/', { pages: { 'https://www.ah.nl/': BLANK + ahTile({ promo: '1+1 gratis' }) }, settings: { autoCheck: false },
    items: [item('ah', 'wi1', { promo: { label: '1+1 gratis', validity: '2026-12-21 t/m 2026-12-27' } })] });
  await t.pass(2000);
  assert.equal((await t.list())['ah:wi1'].promo.validity, '2026-12-21 t/m 2026-12-27');
  await t.close();
});
test('adding next week\'s AH Bonus from a tile does not push it as a current deal', async () => {
  const t = await open('https://www.ah.nl/', { pages: { 'https://www.ah.nl/': BLANK + ahTile({ promo: '1+1 gratis' }), [URLS.ah('wi1')]: ahPage({ promo: '1+1 gratis', from: '2026-12-28', to: '2027-01-03' }) }, settings: { autoCheck: false } });
  await t.page.click('.dw-btn');
  await t.pass(90000);
  assert.equal(t.pushes.length, 0);
  assert.equal((await t.list())['ah:wi1'].upcoming?.label, '1+1 gratis');
  await t.close();
});
test('an earlier 1+1 deal stays in the history when the same promotion is announced again', async () => {
  const t = await open('https://www.ah.nl/producten/product/wi1/x', { pages: { [URLS.ah('wi1')]: ahPage({ promo: '1+1 gratis', from: '2026-12-28', to: '2027-01-03' }) }, settings: { autoCheck: false },
    items: [item('ah', 'wi1', { history: [{ at: ago(60 * 24 * HOUR), price: 4, originalPrice: null, promo: '1+1 gratis' }, { at: ago(50 * 24 * HOUR), price: 4, originalPrice: null, promo: null }] })] });
  await t.pass(2000);
  assert.equal((await t.list())['ah:wi1'].history[0]?.promo, '1+1 gratis');
  await t.close();
});

// ---------- alerts ----------
test('a push that could not be delivered is sent again later', async () => {
  const t = await open('https://feedly.com/i', { pages: { ...FEEDLY, [URLS.jumbo('1PAK')]: jumboPage({ promo: '1+1 gratis' }) }, ntfyStatus: 0, settings: { lastAutoCheck: null }, items: [item('jumbo', '1PAK', { lastCheckedAt: null, lastSeenAt: null })] });
  await t.pass(60000);
  assert.equal(t.pushes.length, 1);
  t.ntfyStatus = 200;
  await t.pass(8 * HOUR, 5 * MIN);
  assert.equal(t.pushes.length, 2, 'should retry once and then stop');
  await t.close();
});
test('a push refused by ntfy (429) is sent again later', async () => {
  const t = await open('https://feedly.com/i', { pages: { ...FEEDLY, [URLS.jumbo('1PAK')]: jumboPage({ promo: '1+1 gratis' }) }, ntfyStatus: 429, settings: { lastAutoCheck: null }, items: [item('jumbo', '1PAK', { lastCheckedAt: null, lastSeenAt: null })] });
  await t.pass(60000);
  t.ntfyStatus = 200;
  await t.pass(HOUR, 5 * MIN);
  assert.equal(t.pushes.length, 2);
  await t.close();
});
test('the same deal is pushed once', async () => {
  const t = await open('https://feedly.com/i', { pages: { ...FEEDLY, [URLS.jumbo('1PAK')]: jumboPage({ promo: '1+1 gratis' }) }, settings: { lastAutoCheck: null }, items: [item('jumbo', '1PAK', { lastCheckedAt: null, lastSeenAt: null })] });
  await t.pass(14 * HOUR, 5 * MIN);
  assert.equal(t.pushes.length, 1);
  await t.close();
});

// ---------- background checks ----------
test('a tab that stays open checks again after 6 hours', async () => {
  const t = await open('https://feedly.com/i', { pages: { ...FEEDLY, [URLS.jumbo('1PAK')]: jumboPage() }, items: [item('jumbo', '1PAK')] });
  await t.pass(7 * HOUR, 5 * MIN);
  assert.ok(t.reqs.length >= 1);
  await t.close();
});
test('an AH-only check does not postpone the check of the other shops', async () => {
  const t = await open('https://www.ah.nl/', { pages: { ...AHHOME, [URLS.ah('wi1')]: ahPage(), [URLS.jumbo('1PAK')]: jumboPage() }, settings: { lastAutoCheck: ago(5 * HOUR) },
    items: [item('ah', 'wi1', { lastSeenAt: ago(30 * HOUR), lastCheckedAt: ago(30 * HOUR) }), item('jumbo', '1PAK', { lastSeenAt: ago(5 * HOUR), lastCheckedAt: ago(5 * HOUR) })] });
  await t.pass(2 * HOUR, MIN);
  assert.ok(t.reqs.some((u) => u.includes('jumbo')));
  await t.close();
});
test('one AH product that keeps failing does not make every ah.nl visit re-read all AH products', async () => {
  const t = await open('https://www.ah.nl/', { pages: { ...AHHOME, [URLS.ah('wi2')]: ahPage({ id: 'wi2' }), [URLS.ah('wi3')]: ahPage({ id: 'wi3' }) },
    items: [item('ah', 'wi1', { lastError: 'HTTP 404', lastCheckedAt: ago(10 * MIN) }), item('ah', 'wi2'), item('ah', 'wi3')] });
  await t.pass(60000);
  assert.deepEqual(t.reqs, []);
  await t.close();
});
test('an interrupted check continues with the products it had not reached', async () => {
  const t = await open('https://feedly.com/i', { pages: { ...FEEDLY, [URLS.jumbo('1PAK')]: jumboPage(), [URLS.jumbo('2PAK')]: jumboPage() }, settings: { lastAutoCheck: ago(24 * HOUR) },
    items: [item('jumbo', '1PAK', { lastCheckedAt: ago(5 * MIN), lastSeenAt: ago(5 * MIN) }), item('jumbo', '2PAK', { lastCheckedAt: ago(24 * HOUR), lastSeenAt: ago(24 * HOUR) })] });
  await t.pass(60000);
  assert.deepEqual(t.reqs, [URLS.jumbo('2PAK')]);
  await t.close();
});
test('after AH asks for a security check, the other AH products are not requested', async () => {
  const wall = '<html><body>x</body></html>';
  const t = await open('https://feedly.com/i', { pages: { ...FEEDLY, [URLS.ah('wi1')]: wall, [URLS.ah('wi2')]: wall, [URLS.ah('wi3')]: wall }, settings: { lastAutoCheck: null },
    items: ['wi1', 'wi2', 'wi3'].map((id) => item('ah', id, { lastCheckedAt: null, lastSeenAt: null })) });
  await t.pass(3 * MIN);
  assert.equal(t.reqs.length, 1);
  await t.close();
});

// ---------- reading prices and promotions ----------
test('HEMA: "100% katoen" is not a promotion', async () => {
  const t = await open(URLS.hema('12345678'), { pages: { [URLS.hema('12345678')]: hemaPage({ extra: '<span>100% katoen</span>' }) }, items: [item('hema', '12345678', { price: 5 })] });
  await t.pass(2000);
  assert.equal((await t.list())['hema:12345678'].promo, null);
  await t.close();
});
test('HEMA: "30% korting" and "2+1 gratis" are promotions', async () => {
  for (const label of ['30% korting', '2+1 gratis', '-30%']) {
    const t = await open(URLS.hema('12345678'), { pages: { [URLS.hema('12345678')]: hemaPage({ label }) }, items: [item('hema', '12345678', { price: 5 })] });
    await t.pass(2000);
    assert.equal((await t.list())['hema:12345678'].promo?.label, label);
    await t.close();
  }
});
test('a price written as "5" or "2.5" in the page data is read', async () => {
  for (const [price, want] of [['5', 5], ['2.5', 2.5], [3, 3]]) {
    const t = await open(URLS.hema('12345678'), { pages: { [URLS.hema('12345678')]: hemaPage({ price }) }, items: [item('hema', '12345678', { price: 99 })] });
    await t.pass(2000);
    assert.equal((await t.list())['hema:12345678'].price, want);
    await t.close();
  }
});
for (const [label, price, watchFor] of [['2 voor 5 euro', 5, '1+1'], ['2 voor €5', 5, '1+1'], ['3 halen 2 betalen', 3, '2+1'], ['3 voor 2', 3, '2+1'], ['2e halve prijs', 3, '25'], ['1 + 1 gratis', 3, '1+1'], ['2 voor 3.99', 4, '1+1']]) {
  test(`"${label}" is recognised as ${watchFor} or better`, async () => {
    const t = await open('https://www.ah.nl/', { pages: AHHOME, settings: { autoCheck: false }, items: [item('ah', 'wi1', { price, watchFor, promo: { label, validity: null } })] });
    assert.match(await t.page.innerText('#dw-fab'), /1 deal/);
    await t.close();
  });
}
test('1+1 is not reported for a smaller discount', async () => {
  for (const label of ['2+1 gratis', '2e halve prijs', '3 voor 2', 'Bonus', '2 voor €9']) {
    const t = await open('https://www.ah.nl/', { pages: AHHOME, settings: { autoCheck: false }, items: [item('ah', 'wi1', { price: 5, watchFor: '1+1', promo: { label, validity: null } })] });
    assert.doesNotMatch(await t.page.innerText('#dw-fab'), /deal/, label);
    await t.close();
  }
});
test('best earlier deal counts "2 voor 3.99" per item', async () => {
  const t = await open('https://www.ah.nl/', { pages: AHHOME, settings: { autoCheck: false },
    items: [item('ah', 'wi1', { history: [{ at: ago(60 * 24 * HOUR), price: 2.79, originalPrice: null, promo: '2 voor 3.99' }, { at: ago(50 * 24 * HOUR), price: 2.79, originalPrice: null, promo: null }] })] });
  await t.panel();
  assert.match(await t.page.innerText('#dw-panel'), /€2,00 per stuk/);
  await t.close();
});

// ---------- panel ----------
const many = () => Array.from({ length: 20 }, (_, i) => item('ah', `wi${100 + i}`));
test('changing a product far down the list keeps the scroll position', async () => {
  const t = await open('https://www.ah.nl/', { pages: AHHOME, items: many(), settings: { autoCheck: false } });
  await t.panel();
  const top = () => t.page.$eval('#dw-panel .dw-body', (b) => b.scrollTop);
  await t.page.$eval('#dw-panel .dw-body', (b) => { b.scrollTop = 600; });
  const before = await top();
  await t.page.selectOption('[data-watch="ah:wi115"]', '1+1');
  assert.ok(before > 300);
  assert.ok(Math.abs((await top()) - before) < 5, `scroll went from ${before} to ${await top()}`);
  await t.close();
});
test('typing a target price is not interrupted by an update from another tab', async () => {
  const t = await open('https://www.ah.nl/', { pages: AHHOME, items: many(), settings: { autoCheck: false } });
  await t.panel();
  await t.page.click('[data-target="ah:wi101"]');
  await t.page.keyboard.type('2');
  await t.page.evaluate(() => window.__listeners['watchlist.v1']('', null, null, true));
  await t.page.keyboard.type('.50');
  await t.page.keyboard.press('Tab');
  assert.equal((await t.list())['ah:wi101'].targetPrice, 2.5);
  await t.close();
});
test('gratis verzending is not a promotion at HEMA', async () => {
  const t = await open(URLS.hema('12345678'), { pages: { [URLS.hema('12345678')]: hemaPage({ extra: '<span>gratis verzending vanaf €30</span>' }) }, items: [item('hema', '12345678')] });
  await t.pass(2000);
  assert.equal((await t.list())['hema:12345678'].promo, null);
  await t.close();
});
test('the test run in the menu reads everything and sends a summary', async () => {
  const t = await open('https://www.ah.nl/', { pages: { ...AHHOME, [URLS.jumbo('1PAK')]: jumboPage() }, items: [item('jumbo', '1PAK')], settings: { autoCheck: false } });
  await t.page.evaluate(() => window.__cmds['Deal Watchlist…']());
  await t.page.click('text=Test: alles nu checken');
  await t.pass(20000);
  assert.match(t.pushes[0].url, /1 ok, 0 niet gelukt/);
  await t.close();
});
test('the page scripts raise no errors', async () => {
  const t = await open('https://www.ah.nl/', { pages: AHHOME, items: many() });
  await t.panel();
  await t.pass(5000);
  assert.deepEqual(t.errors, []);
  await t.close();
});
if (/dw-undo/.test(SCRIPT)) test('a removed product can be put back with its history', async () => {
  const h = [{ at: ago(HOUR), price: 4, originalPrice: null, promo: null }];
  const t = await open('https://www.ah.nl/', { pages: AHHOME, items: [item('ah', 'wi1', { history: h })], settings: { autoCheck: false } });
  await t.panel();
  await t.page.click('[data-remove]');
  assert.deepEqual(Object.keys(await t.list()), []);
  await t.page.click('.dw-undo');
  assert.deepEqual((await t.list())['ah:wi1'].history, h);
  await t.close();
});

let failed = 0;
const only = process.env.ONLY;
for (const [name, fn] of tests) {
  if (only && !name.includes(only)) continue;
  try { await fn(); console.log('ok    ' + name); } catch (e) { failed++; console.log('FAIL  ' + name + '\n        ' + String(e.message).split('\n').slice(0, 6).join('\n        ')); }
}
await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
