// ==UserScript==
// @name         Supermarket Deal Watchlist (AH, Jumbo, Dirk, PLUS, HEMA)
// @namespace    deals.watchlist
// @version      0.16.1
// @updateURL    https://raw.githubusercontent.com/bservet/deal-watchlist-userscript/main/supermarket-watchlist.user.js
// @downloadURL  https://raw.githubusercontent.com/bservet/deal-watchlist-userscript/main/supermarket-watchlist.user.js
// @description  Add products from ah.nl, jumbo.com, dirk.nl, plus.nl and hema.nl to one watchlist. Checks your watchlist in the background while you browse and pushes deals to your phone (ntfy).
// @match        https://www.ah.nl/*
// @match        https://www.jumbo.com/*
// @match        https://www.dirk.nl/*
// @match        https://www.plus.nl/*
// @match        https://www.hema.nl/*
// @match        https://tweakers.net/*
// @match        https://*.tweakers.net/*
// @match        https://feedly.com/*
// @match        https://*.feedly.com/*
// @connect      www.ah.nl
// @connect      www.jumbo.com
// @connect      www.dirk.nl
// @connect      www.hema.nl
// @connect      api.github.com
// @connect      ntfy.sh
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @grant        GM_addStyle
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * Storage (Tampermonkey GM storage, shared across all five sites):
 *   "watchlist.v1" = { version: 1, items: { "<store>:<productId>": Item } }
 *   Item = {
 *     key, store, productId, name, url, image, unit,
 *     price, originalPrice, promo: { label, validity } | null,
 *     targetPrice,             // optional: alert when price <= this
 *     lowestPrice,             // lowest price ever observed
 *     history: [{ at, price, originalPrice, promo }],   // only appended on change
 *     upcoming: { label, validity, price } | null,      // announced promotion that has not started yet
 *     addedAt, lastSeenAt, lastCheckedAt, lastError,
 *     lastAlertKey,            // deal that was pushed to the phone
 *     shownAlertKey,           // deal that was shown as a browser notification
 *     group,                   // optional: same id = the same product at another shop
 *     noLink                   // you said the suggested match at another shop is not the same product
 *   }
 *   "settings.v1" = { autoCheck, autoCheckHours, notify, lastAutoCheck, ntfyTopic, defaultWatch,
 *                     weekly, weeklySent (Monday of the week), shopAlerts: { "<store>": last warning } }
 *   "extras.v1"   = { triedAt, readAt, error, deals, upcoming, packed }  (your personal Jumbo offers, for deals.json)
 *   "points.v1"   = { triedAt, readAt, error, points }  (your HEMA points, for deals.json)
 *   "github.v1"   = { repo, token, path, lastJson, lastSyncAt, lastError }  (optional sync of watchlist.json, history.json and deals.json)
 *
 * Selectors were checked on the live sites on 12 Dec 2026. Supermarket sites
 * change often; every site-specific selector lives in ADAPTERS below.
 */
(function () {
  'use strict';

  const LIST_KEY = 'watchlist.v1';
  const SETTINGS_KEY = 'settings.v1';
  const LOCK_KEY = 'checkLock';
  const ALERT_LOCK_KEY = 'alertLock';
  const GH_KEY = 'github.v1';
  const EXTRAS_KEY = 'extras.v1';
  const POINTS_KEY = 'points.v1';
  const GH_DEFAULT = { repo: 'bservet/deal-checker', path: 'watchlist.json', token: '', lastJson: null, lastSyncAt: null, lastError: null };
  const HISTORY_MAX = 200;
  const DEFAULT_SETTINGS = { autoCheck: true, autoCheckHours: 6, notify: true, lastAutoCheck: null, ntfyTopic: '', defaultWatch: '1+1', weekly: true };
  // Shops the script checks itself, in the background, from any site (PLUS only while you're on plus.nl).
  const BROWSER_STORES = new Set(['ah', 'jumbo', 'dirk', 'hema', 'plus']);

  // ---------- small helpers ----------
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nowIso = () => new Date().toISOString();
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Today's date on this computer (not UTC, which is still yesterday just after midnight).
  const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const euro = (n) => (n == null ? '–' : '€' + Number(n).toFixed(2).replace('.', ','));

  // Visible text of an element, text nodes joined by spaces (works on parsed docs too).
  function textOf(el) {
    if (!el) return '';
    const doc = el.ownerDocument || document;
    const w = doc.createTreeWalker(el, 4 /* SHOW_TEXT */);
    const parts = [];
    let n;
    while ((n = w.nextNode())) {
      const p = n.parentNode;
      if (p && /^(SCRIPT|STYLE|NOSCRIPT)$/.test(p.nodeName)) continue;
      const t = n.nodeValue.replace(/ /g, ' ').trim();
      if (t) parts.push(t);
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  // First price-looking number: "€ 2,35", "1 . 49", "voor1.49" -> 2.35 / 1.49
  function parsePrice(s) {
    if (s == null) return null;
    if (typeof s === 'number') return s;
    const t = String(s).replace(/ /g, ' ').replace(/(\d)\s*([.,])\s*(\d)/g, '$1$2$3');
    const m = t.match(/(\d+)[.,](\d{2})(?!\d)/);
    return m ? parseFloat(m[1] + '.' + m[2]) : null;
  }

  // Prices in page data are plain numbers, sometimes as text: "5", "2.5", "3.99".
  const parseNumber = (v) => (/^\s*\d+([.,]\d{1,2})?\s*$/.test(String(v ?? '')) ? parseFloat(String(v).replace(',', '.')) : parsePrice(v));

  // Start and end date (YYYY-MM-DD, or null when unknown) of a promotion, from what the shop shows:
  // "2026-12-21 t/m 2026-12-27", "Geldig van wo 23 dec t/m di 29 dec", "t/m 29 december".
  const MONTHS = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
  function promoDates(validity) {
    const s = String(validity || '').toLowerCase().replace(/maart/g, 'mrt');
    const [left, right] = s.includes('t/m') ? s.split('t/m') : [s, ''];
    const read = (part) => {
      const iso = part.match(/\d{4}-\d{2}-\d{2}/);
      if (iso) return { iso: iso[0] };
      const m = part.match(new RegExp(`(\\d{1,2})(?:\\s+(${MONTHS.join('|')})[a-z]*\\.?(?:\\s+(\\d{4}))?)?(?!\\d)`));
      return m ? { day: +m[1], month: m[2] ? MONTHS.indexOf(m[2]) : null, year: m[3] ? +m[3] : null } : null;
    };
    // Without a year, take the one that puts the date closest to `near`.
    const toIso = (d, near) => {
      if (!d) return null;
      if (d.iso) return d.iso;
      if (d.month == null) return null;
      const at = (y) => Date.UTC(y, d.month, d.day);
      const y0 = new Date(near).getUTCFullYear();
      const year = d.year ?? [y0 - 1, y0, y0 + 1].sort((a, b) => Math.abs(at(a) - near) - Math.abs(at(b) - near))[0];
      return new Date(at(year)).toISOString().slice(0, 10);
    };
    const to = read(right), from = read(left);
    if (from && !from.iso && from.month == null && to) from.month = to.month ?? null; // "23 t/m 29 december"
    const end = toIso(to, Date.now());
    const start = toIso(from, end ? Date.parse(end) : Date.now());
    return { start, end };
  }

  // <deal-rules> (copied verbatim into the cloud checker's deal-rules.js)
  // "2 voor 3.99", "2 voor €5", "3 stuks voor 5 euro" -> how many for how much
  function bundle(label) {
    const m = String(label || '').toLowerCase().match(/(\d+)\s*(?:stuks\s*)?voor\s*€?\s*(\d+)(?:[.,](\d{2}))?(?!\d)/);
    return m && +m[1] > 0 ? { count: +m[1], total: +(m[2] + '.' + (m[3] || '00')) } : null;
  }

  // Estimated discount (0..1) of a promotion, from its label and prices. null = unknown.
  function promoDiscount(label, price, originalPrice) {
    const l = String(label || '').toLowerCase().replace(/\s+/g, ' ');
    let m;
    if ((m = l.match(/(\d+)\s*\+\s*(\d+)\s*gratis/))) return +m[2] / (+m[1] + +m[2]);           // 1+1 gratis = 0.5, 2+1 = 0.33
    if ((m = l.match(/(\d+)e\s*(?:artikel\s*)?gratis/))) return 1 / +m[1];                     // 3e gratis = 0.33
    if ((m = l.match(/(\d+)e\s*(?:artikel\s*)?halve\s*prijs/))) return 0.5 / +m[1];            // 2e halve prijs = 0.25
    if ((m = l.match(/(\d+)\s*%\s*(?:volume\s*)?(?:korting|voordeel)/))) return +m[1] / 100;     // 30% korting
    if ((m = l.match(/(\d+)\s*halen\D{0,3}(\d+)\s*betalen/)) && +m[1] > +m[2]) return 1 - m[2] / m[1]; // 3 halen 2 betalen
    if ((m = l.match(/(\d+)\s*voor\s*(\d+)(?![\d.,]|\s*euro)/)) && +m[1] > +m[2]) return 1 - m[2] / m[1]; // 3 voor 2
    const regular = originalPrice ?? price;
    const b = bundle(l);
    if (b && regular) {
      const { count, total } = b;
      // PLUS shows the bundle price itself as "price"; then originalPrice is the bundle's regular price.
      const regularTotal = originalPrice && price && Math.abs(price - total) < 0.005 ? originalPrice : count * regular;
      const d = 1 - total / regularTotal;
      if (d > 0 && d < 1) return d;
    }
    if (originalPrice && price && originalPrice > price) return 1 - price / originalPrice;      // was/now price
    return null;
  }

  // What one item really costs under a promotion.
  function pricePerItem(label, price, originalPrice) {
    if (price == null) return null;
    const d = promoDiscount(label, price, originalPrice);
    // "1+1 gratis" doesn't change the shelf price; "voor 3.99" / "30% korting" already lowered it.
    if (d != null && /gratis|halve prijs|betalen/i.test(label)) return price * (1 - d);
    const b = bundle(label);
    if (!b) return price;
    if (/voor\s*\d+(?![\d.,]|\s*euro)/i.test(label) && b.count > b.total) return price * (1 - d); // 3 voor 2
    return b.total / b.count;
  }

  // Price of one item right now, with the current promotion.
  const itemPrice = (it) => (it.price == null ? null : it.promo ? pricePerItem(it.promo.label, it.price, it.originalPrice) : it.price);

  // What a product is watched for. Without a choice, "any": every promotion counts.
  const WATCH_OPTIONS = {
    any: { label: 'elke aanbieding', min: 0 },
    '25': { label: '25% korting of meer', min: 0.245 },
    '2+1': { label: '2+1 gratis of beter', min: 0.33 },
    '1+1': { label: '1+1 gratis of beter', min: 0.495 },
    target: { label: 'alleen doelprijs', min: null },
  };

  const isBonusBox = (promo) => /^bonus box\b/i.test(promo?.label || '');

  // Is this product a deal for this person? item: { price, originalPrice, promo: {label}, targetPrice, watchFor }
  function dealReason(item) {
    if (item.targetPrice != null && item.price != null && itemPrice(item) <= item.targetPrice) return 'doelprijs';
    // AH only shows a Bonus Box offer after you activated it, so you want it whatever the discount is.
    if (isBonusBox(item.promo)) return 'Bonus Box';
    const w = WATCH_OPTIONS[item.watchFor || 'any'] || WATCH_OPTIONS.any;
    if (!item.promo || w.min == null) return null;
    if (w.min === 0) return 'aanbieding';
    const d = promoDiscount(item.promo.label, item.price, item.originalPrice);
    return d != null && d >= w.min ? w.label : null;
  }
  // </deal-rules>

  function jsonLd(doc, type) {
    for (const s of $$('script[type="application/ld+json"]', doc)) {
      try {
        const data = JSON.parse(s.textContent);
        const arr = Array.isArray(data) ? data : data['@graph'] || [data];
        const hit = arr.find((x) => x && x['@type'] === type);
        if (hit) return hit;
      } catch (e) { /* ignore broken JSON-LD */ }
    }
    return null;
  }

  // Like jsonLd, but matches @type with a regex (HEMA uses ProductGroup for products with variants).
  function jsonLdAny(doc, re) {
    for (const s of $$('script[type="application/ld+json"]', doc)) {
      try {
        const data = JSON.parse(s.textContent);
        const arr = Array.isArray(data) ? data : data['@graph'] || [data];
        const hit = arr.find((x) => x && re.test(x['@type']) && !/Breadcrumb/.test(x['@type']));
        if (hit) return hit;
      } catch (e) { /* ignore broken JSON-LD */ }
    }
    return null;
  }

  const cleanUrl = (href, base) => {
    const u = new URL(href, base);
    u.search = '';
    u.hash = '';
    return u.href;
  };
  const ogImage = (doc) => $('meta[property="og:image"]', doc)?.content || null;

  // ---------- site adapters ----------
  // Each adapter returns "product" objects:
  // { store, productId, name, url, image, unit, price, originalPrice, promoLabel, promoValidity }
  const ADAPTERS = {
    ah: {
      label: 'Albert Heijn', short: 'AH', color: '#00a0e2', host: 'www.ah.nl', fetchable: true,
      btnPos: 'top:8px;right:8px;left:auto;', // top-left holds AH's own badges
      isProductPage: (u) => /^\/producten\/product\/wi\d+/.test(u.pathname),
      idFromUrl: (url) => (String(url).match(/\/(wi\d+)/) || [])[1] || null,
      cardSelector: '[role="group"][data-testid^="product-card-"][data-testid$="-container"]',
      parseCard(c) {
        const a = $('a[href*="/producten/product/"]', c);
        if (!a) return null;
        const url = cleanUrl(a.getAttribute('href'), 'https://www.ah.nl');
        const promo = textOf($('[data-testid="product-card-promotion-label"]', c));
        return {
          store: 'ah', productId: this.idFromUrl(url), url,
          name: $('img[alt]', c)?.alt || textOf($('[data-testid="product-card-text-container"]', c)),
          image: $('img', c)?.src || null,
          unit: textOf($('[data-testid="product-card-price-description"]', c)) || null,
          price: parsePrice(textOf($('[data-testid="product-card-current-price"]', c))),
          originalPrice: parsePrice(textOf($('[data-testid="product-card-original-price"]', c))),
          promoLabel: promo || null,
          promoValidity: null,
        };
      },
      parseProductPage(doc, url) {
        const ld = jsonLd(doc, 'Product');
        const priceBox = $('[data-testid="pdp-hero-price"]', doc);
        const orig = parsePrice(textOf($('[aria-label^="van "]', priceBox || doc.body)));
        let promo = textOf($('[data-testid="pdp-hero-shield"]', doc));
        if (!promo && orig) promo = 'Bonus';
        const offer = ld?.offers || {};
        return {
          store: 'ah', productId: this.idFromUrl(url), url: cleanUrl(url),
          name: textOf($('h1', doc)) || ld?.name,
          image: (typeof ld?.image === 'string' ? ld.image : null) || ogImage(doc),
          unit: textOf($('[data-testid="pdp-hero-product-tag"]', doc)) || ld?.weight?.value || null,
          price: parseNumber(offer.price) ?? parsePrice(textOf(priceBox)),
          originalPrice: orig,
          promoLabel: promo || null,
          promoValidity: promo && offer.validFrom ? `${offer.validFrom} t/m ${offer.priceValidUntil || '?'}` : null,
        };
      },
      pdpAnchor: () => $('[data-testid="pdp-hero-product-title"]') || $('h1'),
    },

    jumbo: {
      label: 'Jumbo', short: 'Jumbo', color: '#f5c400', host: 'www.jumbo.com', fetchable: true,
      isProductPage: (u) => /^\/producten\/[^/]+-\d+[A-Z]+\/?$/i.test(u.pathname),
      idFromUrl: (url) => (String(url).replace(/\/$/, '').match(/-(\d+[A-Z]+)$/i) || [])[1] || null,
      cardSelector: 'article.product-container',
      price(root) {
        const cur = $('.current-price', root);
        if (!cur) return null;
        const sr = parsePrice(textOf($('.screenreader-only', cur)));
        if (sr != null) return sr;
        const w = textOf($('.whole', cur)), f = textOf($('.fractional', cur));
        return w ? parseFloat(`${w}.${f || '00'}`) : null;
      },
      parseCard(c) {
        const a = $('a.title-link', c) || $('a[href*="/producten/"]', c);
        if (!a) return null;
        const url = cleanUrl(a.getAttribute('href'), 'https://www.jumbo.com');
        // Only "prominent" tags are real promotions; neutral ones are badges like "Goedkoopje".
        const promo = $$('.promotions .jum-tag', c).filter((t) => /prominent/.test(t.className)).map(textOf).join(' · ');
        return {
          store: 'jumbo', productId: this.idFromUrl(url), url,
          name: textOf($('.title-link', c)) || textOf(a),
          image: $('img', c)?.src || null,
          unit: null,
          price: this.price(c),
          originalPrice: parsePrice(textOf($('.promo-price .screenreader-only', c))),
          promoLabel: promo || null,
          promoValidity: textOf($('.card-promotion', c)) || null,
        };
      },
      parseProductPage(doc, url) {
        const ld = jsonLd(doc, 'Product');
        const box = $('.product-panel-info [data-testid="product-price"]', doc) || $('[data-testid="product-price"]', doc);
        const promo = textOf($('.promotion-tags', doc));
        const details = textOf($('.product-details-promotion', doc));
        const validity = (details.match(/Geldig van .*? t\/m \S+ \d+ \S+/) || [])[0] || null;
        return {
          store: 'jumbo', productId: this.idFromUrl(url), url: cleanUrl(url),
          name: textOf($('h1[data-testid="product-title"]', doc) || $('h1', doc)) || ld?.name,
          image: (typeof ld?.image === 'string' ? ld.image : null) || ogImage(doc),
          unit: null,
          price: (box && this.price(box)) ?? parseNumber(ld?.offers?.lowPrice ?? ld?.offers?.price),
          originalPrice: box ? parsePrice(textOf($('.promo-price .screenreader-only', box))) : null,
          promoLabel: promo || null,
          promoValidity: promo ? validity : null,
        };
      },
      pdpAnchor: () => $('h1[data-testid="product-title"]') || $('h1'),
    },

    dirk: {
      label: 'Dirk', short: 'Dirk', color: '#e3051b', host: 'www.dirk.nl', fetchable: true,
      btnPos: 'top:36px;left:6px;', // Dirk's own list button sits in the top-left corner
      isProductPage: (u) => /^\/boodschappen\/.+\/\d+\/?$/.test(u.pathname),
      idFromUrl: (url) => (String(url).replace(/\/$/, '').match(/\/(\d+)$/) || [])[1] || null,
      cardSelector: 'article[data-product-id]',
      fromPriceContainer(pc) {
        if (!pc) return { price: null };
        const big = textOf($('.price-large', pc)), small = textOf($('.price-small', pc));
        const price = big || small ? parseFloat(`${big || 0}.${(small || '00').padStart(2, '0')}`) : null;
        const regular = textOf($('.regular-price', pc));
        const isOffer = pc.classList.contains('offer');
        let label = textOf($('.price-label', pc));
        if (regular) label = label.replace(regular, '').trim();
        return {
          price,
          originalPrice: parsePrice(regular),
          promoLabel: isOffer ? ['Aanbieding', label].filter(Boolean).join(': ') + (regular ? ` (${regular})` : '') : null,
        };
      },
      parseCard(c) {
        const a = $('a.bottom', c) || $('a[href*="/boodschappen/"]', c);
        if (!a) return null;
        const url = cleanUrl(a.getAttribute('href'), 'https://www.dirk.nl');
        return {
          store: 'dirk', productId: c.dataset.productId || this.idFromUrl(url), url,
          name: textOf($('.title', c)) || $('img', c)?.title,
          image: $('img.main-image', c)?.src || null,
          unit: textOf($('.subtitle', c)) || null,
          ...this.fromPriceContainer($('.price-container', c)),
          promoValidity: null,
        };
      },
      parseProductPage(doc, url) {
        const p = this.fromPriceContainer($('main .price-container', doc) || $('.price-container', doc));
        return {
          store: 'dirk', productId: this.idFromUrl(url), url: cleanUrl(url),
          name: textOf($('h1', doc)),
          image: ogImage(doc),
          unit: null,
          ...p,
          promoValidity: p.promoLabel ? textOf($('.offer-runtime', doc)) || null : null,
        };
      },
      pdpAnchor: () => $('h1'),
    },

    plus: {
      // plus.nl renders in the browser (no server HTML), so background checks
      // load the product page in a hidden frame and only run while you are on plus.nl.
      label: 'PLUS', short: 'PLUS', color: '#7ab51d', host: 'www.plus.nl', fetchable: false,
      isProductPage: (u) => /^\/product\/[^/]+-\d+\/?$/.test(u.pathname),
      idFromUrl: (url) => (String(url).replace(/\/$/, '').match(/-(\d+)$/) || [])[1] || null,
      cardSelector: 'a[href^="/product/"]',
      parseCard(c) {
        const url = cleanUrl(c.getAttribute('href'), 'https://www.plus.nl');
        const leafTexts = $$('span', c).filter((e) => !e.children.length).map(textOf);
        const int = textOf($('.product-header-price-integer', c)).replace(/\D/g, '');
        const dec = textOf($('.product-header-price-decimals', c)).replace(/\D/g, '');
        return {
          store: 'plus', productId: this.idFromUrl(url), url,
          name: textOf($('.plp-item-name', c)) || $('img', c)?.alt,
          image: $('img', c)?.src || null,
          unit: leafTexts.find((t) => /^Per\s/i.test(t)) || null,
          price: int ? parseFloat(`${int}.${dec || '00'}`) : null,
          originalPrice: parsePrice(textOf($('.product-header-price-previous', c))),
          promoLabel: textOf($('.promo-offer-label', c)) || null,
          promoValidity: leafTexts.find((t) => /^t\/m\s/i.test(t)) || null,
        };
      },
      parseProductPage(doc, url) {
        const ld = jsonLd(doc, 'Product');
        const offer = ld?.offers || {};
        const specs = [].concat(offer.priceSpecification || []);
        const strike = specs.find((s) => /Strikethrough/i.test(s.priceType || ''));
        const cur = specs.find((s) => s !== strike) || offer;
        const promo = textOf($('.product-detail-content-wrapper .promo-offer-label', doc)) || (strike ? offer.description || 'Aanbieding' : null);
        const int = textOf($('.product-header-price-integer', doc)).replace(/\D/g, '');
        const dec = textOf($('.product-header-price-decimals', doc)).replace(/\D/g, '');
        return {
          store: 'plus', productId: this.idFromUrl(url) || ld?.sku, url: cleanUrl(url),
          name: textOf($('h1', doc)) || ld?.name,
          image: ld?.image || ogImage(doc),
          unit: ld?.weight?.value ? `Per ${ld.weight.value}` : null,
          price: parseNumber(cur?.price) ?? (int ? parseFloat(`${int}.${dec || '00'}`) : null),
          originalPrice: parseNumber(strike?.price) ?? parsePrice(textOf($('.product-header-price-previous', doc))),
          promoLabel: promo || null,
          promoValidity: promo && cur?.validFrom ? `${cur.validFrom} t/m ${cur.validThrough || '?'}` : null,
        };
      },
      pdpAnchor: () => $('.product-header-title') || $('h1'),
      ready: (doc) => !!jsonLd(doc, 'Product'),
    },

    hema: {
      // HEMA runs two site generations side by side: older tiles carry a data-gtmproduct JSON blob,
      // newer ("hds:" classes, Next.js) tiles and product pages don't. Both are handled.
      label: 'HEMA', short: 'HEMA', color: '#e3001b', host: 'www.hema.nl', fetchable: true,
      btnPos: 'top:8px;right:52px;left:auto;', // left of HEMA's own heart; top-left holds labels like "nieuw"
      isProductPage: (u) => /-[0-9a-z]{5,}\.html$/i.test(u.pathname) && !!jsonLdAny(document, /Product/),
      idFromUrl: (url) => (String(url).match(/-([0-9a-z]{5,})\.html(?:[?#]|$)/i) || [])[1]?.toUpperCase() || null,
      cardSelector: 'div[data-productid]', // other elements (img, price, size options) carry the attribute too
      // Not every "gratis" or "%" is a promotion: "gratis verzending", "100% katoen".
      isPromoText: (t) => t.length < 40 && /gratis|korting|halve prijs|\d\s*voor\s*€?\s*\d|^-?\s*\d+\s*%$|\d\s*\+\s*\d/i.test(t)
        && !/verzend|bezorg|retour|lever|ophalen/i.test(t),
      parseCard(c) {
        const a = $$('a[href*=".html"]', c).find((x) => !/wishlist/.test(x.href));
        if (!a) return null;
        const url = cleanUrl(a.getAttribute('href'), 'https://www.hema.nl');
        let gtm = {};
        try { gtm = JSON.parse(c.dataset.gtmproduct || '{}'); } catch (e) { /* new layout */ }
        const clean = (v) => (v && v !== 'empty' ? v : null);
        const labels = $$('div, strong, span', c).filter((e) => !e.children.length).map(textOf).filter(this.isPromoText);
        const srPrice = $$('.hds\\:sr-only, .sr-only', c).map((e) => parsePrice(textOf(e))).find((v) => v != null);
        const int = textOf($('.price .integer, .price-sales', c)), dec = textOf($('sup.decimal', c));
        return {
          store: 'hema', productId: this.idFromUrl(url), url,
          name: clean(gtm.name) || textOf($('p', c)) || $('img[alt]', c)?.alt || null,
          image: $('img', c)?.currentSrc || $('img', c)?.src || null,
          unit: null,
          price: parseNumber(gtm.price) ?? srPrice ?? (int ? parseFloat(`${int.replace(/\D/g, '')}.${dec || '00'}`) : null),
          originalPrice: null,
          promoLabel: clean(gtm.promoLabel) || labels[0] || null,
          promoValidity: null,
        };
      },
      parseProductPage(doc, url) {
        const ld = jsonLdAny(doc, /Product/) || {};
        const offers = [].concat(ld.offers || [], ...(ld.hasVariant || []).map((v) => v.offers || []));
        const prices = offers.map((o) => parseNumber(o.price ?? o.lowPrice)).filter((v) => v != null);
        // Promotion label sits just above the title; dates come from the page's embedded data.
        const h1 = $('h1', doc);
        let label = null;
        for (let box = h1 && h1.parentElement, i = 0; box && i < 4 && !label; box = box.parentElement, i++) {
          label = $$('div, span, strong', box).filter((e) => !e.children.length).map(textOf).find(this.isPromoText) || null;
        }
        let validity = null;
        const raw = $$('script:not([src])', doc).map((s) => s.textContent).join('\n').replace(/\\+"/g, '"');
        // In-store-only products (fresh food) have no price in JSON-LD; take the first price valid today from the page data.
        if (!prices.length) {
          const day = today();
          for (const pm of raw.matchAll(/"toIncludingVat":([0-9.]+),"validFrom":"([0-9-]{10})[^"]*","validTo":"([0-9-]{10})/g)) {
            if (pm[2] <= day && day <= pm[3]) { prices.push(parseFloat(pm[1])); break; }
          }
        }
        const m = label && raw.match(new RegExp('"validFrom":"([0-9-]{10})[^"]*","validTo":"([0-9-]{10})[^"]*"(?:(?!"validFrom")[\\s\\S]){0,400}?"actionSigning":"' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"'));
        if (m) validity = `${m[1]} t/m ${m[2]}`;
        return {
          store: 'hema', productId: this.idFromUrl(url), url: cleanUrl(url),
          name: textOf(h1) || ld.name,
          image: [].concat(ld.image || [])[0] || ogImage(doc),
          unit: null,
          price: prices.length ? Math.min(...prices) : null,
          originalPrice: null,
          promoLabel: label,
          promoValidity: validity,
        };
      },
      pdpAnchor: () => $('h1'),
    },
  };

  const HOST_TO_STORE = { 'www.ah.nl': 'ah', 'www.jumbo.com': 'jumbo', 'www.dirk.nl': 'dirk', 'www.plus.nl': 'plus', 'www.hema.nl': 'hema' };
  const STORE = HOST_TO_STORE[location.hostname];
  const SITE = ADAPTERS[STORE];
  // On every other site the script only runs the silent background check
  // (normal requests from your own browser), at most every autoCheckHours. No UI there.
  const BACKGROUND = !SITE;
  if (BACKGROUND && window.top !== window.self) return;
  // A page opened with #dw-check runs the check now, even if the last one was < 12 h ago.
  // #dw-test does the same and also sends a summary to ntfy, even without deals.
  const TEST_RUN = location.hash === '#dw-test';
  const FORCE_CHECK = location.hash === '#dw-check' || TEST_RUN;

  // ---------- storage ----------
  const loadList = () => {
    const l = GM_getValue(LIST_KEY, null);
    return l && l.items ? l : { version: 1, items: {} };
  };
  const saveList = (l) => { GM_setValue(LIST_KEY, l); scheduleSync(); };
  const loadSettings = () => {
    const s = Object.assign({}, DEFAULT_SETTINGS, GM_getValue(SETTINGS_KEY, {}));
    if (s.autoCheckHours === 12) s.autoCheckHours = 6; // old default
    return s;
  };
  // Send deal pushes shortly after you add a product or change what it's watched for,
  // instead of waiting for the next background check. The delay lets you set the options first.
  let notifyTimer;
  const scheduleNotify = () => { clearTimeout(notifyTimer); notifyTimer = setTimeout(() => notifyDeals(), 60 * 1000); };
  const saveSettings = (s) => GM_setValue(SETTINGS_KEY, s);
  const keyOf = (p) => `${p.store}:${p.productId}`;

  function addHistory(item, at) {
    item.history = item.history || [];
    const promo = item.promo ? item.promo.label : null;
    const last = item.history[item.history.length - 1];
    if (!last || last.price !== item.price || last.promo !== promo) {
      item.history.push({ at, price: item.price, originalPrice: item.originalPrice ?? null, promo });
      if (item.history.length > HISTORY_MAX) item.history.splice(0, item.history.length - HISTORY_MAX);
    }
    // Keep one year of price history (so "beste eerdere deal" and "laagste" cover the last year).
    const yearAgo = new Date(Date.now() - 365 * 86400000).toISOString();
    if (item.history[0].at < yearAgo) {
      item.history = item.history.filter((h) => h.at >= yearAgo);
      item.lowestPrice = Math.min(item.price, ...item.history.map((h) => h.price));
    }
    item.lowestPrice = item.lowestPrice == null ? item.price : Math.min(item.lowestPrice, item.price);
  }

  // Promotions start and end on their own dates, also when the shop can't be checked that day:
  // one that has ended is no longer a deal, and an upcoming one becomes current on its start date.
  function applyPromoDates(list) {
    let changed = false;
    const day = today();
    for (const it of Object.values(list.items)) {
      const end = it.promo && promoDates(it.promo.validity).end;
      if (end && end < day) {
        if (it.originalPrice != null) it.price = it.originalPrice;
        it.originalPrice = null;
        it.promo = null;
        if (it.price != null) addHistory(it, nowIso());
        changed = true;
      }
      const u = it.upcoming;
      const dates = u && promoDates(u.validity);
      if (!u || !dates.start || dates.start > day) continue;
      it.upcoming = null;
      changed = true;
      if (dates.end && dates.end < day) continue; // came and went while the browser was closed
      if (u.price != null && it.price != null && u.price < it.price) it.originalPrice = it.price;
      if (u.price != null) it.price = u.price;
      it.promo = { label: u.label, validity: u.validity };
      if (it.price != null) addHistory(it, nowIso());
    }
    return changed;
  }

  // AH tiles show next week's Bonus without saying so; only the product page has the dates.
  const needsPage = (item, p) => !!(p.fromTile && p.store === 'ah' && p.promoLabel
    && !(item?.promo?.validity && item.promo.label === p.promoLabel) && item?.upcoming?.label !== p.promoLabel);

  // p.fromTile: read from a product tile, which has no promotion dates and sometimes a shorter label.
  function recordObservation(item, p) {
    if (!p || p.price == null) return false;
    const at = nowIso(), day = today();
    p = { ...p };
    // A struck-through higher price without a label is still a discount.
    if (!p.promoLabel && p.originalPrice != null && p.originalPrice > p.price) p.promoLabel = 'Korting';
    for (const f of ['name', 'image', 'unit', 'url']) if (p[f]) item[f] = p[f];
    if (p.fromTile && p.promoLabel && !p.promoValidity) {
      if (item.upcoming && item.upcoming.label === p.promoLabel) p.promoValidity = item.upcoming.validity;
      else if (item.promo?.validity && (item.promo.label === p.promoLabel || item.price === p.price)) {
        p.promoLabel = item.promo.label;
        p.promoValidity = item.promo.validity;
      }
    }
    const { start } = promoDates(p.promoValidity);
    // A promotion that starts later (AH shows next week's Bonus): keep today's price, remember the promo as upcoming.
    if (p.promoLabel && start && start > day) {
      item.upcoming = { label: p.promoLabel, validity: p.promoValidity, price: p.price };
      Object.assign(p, { price: p.originalPrice ?? p.price, originalPrice: null, promoLabel: null, promoValidity: null });
    } else item.upcoming = null;
    // AH shows an activated Bonus Box offer only while you are signed in. A check from another site (or another browser
    // container) may not be, so seeing no offer doesn't mean it is gone: keep it until its end date.
    if (!p.promoLabel && isBonusBox(item.promo) && promoDates(item.promo.validity).end >= day) {
      Object.assign(p, { price: item.price, originalPrice: item.originalPrice, promoLabel: item.promo.label, promoValidity: item.promo.validity });
    }
    item.price = p.price;
    item.originalPrice = p.originalPrice ?? null;
    item.promo = p.promoLabel ? { label: p.promoLabel, validity: p.promoValidity || null } : null;
    item.lastSeenAt = at;
    if (!p.fromTile) item.lastCheckedAt = at;
    item.lastError = null;
    addHistory(item, at);
    return true;
  }

  function addProduct(p) {
    if (!p || !p.productId) return toast('Kon dit product niet lezen (selector verouderd?)', true);
    const list = loadList();
    const key = keyOf(p);
    const item = list.items[key] || {
      key, store: p.store, productId: p.productId, targetPrice: null, watchFor: loadSettings().defaultWatch, history: [], addedAt: nowIso(),
    };
    const isNew = !list.items[key];
    for (const f of ['name', 'image', 'unit', 'url']) if (p[f]) item[f] = p[f];
    const unsure = needsPage(item, p);
    // Until the product page confirms the dates, note only the normal price.
    recordObservation(item, unsure ? { ...p, price: p.originalPrice ?? p.price, originalPrice: null, promoLabel: null } : p);
    list.items[key] = item;
    const g = loadGh();
    if (g.deleted) delete g.deleted[key];
    if (isNew) g.lastHistoryAt = null; // an earlier history of this product may still be in GitHub
    saveGh(g);
    saveList(list);
    toast(`Toegevoegd: ${item.name || key}`);
    if (unsure) readPageSoon(key); else scheduleNotify();
    setTimeout(() => openAndFocus(key), 0); // after the button refresh, which re-renders the panel
  }

  function removeKey(key) {
    const list = loadList();
    const item = list.items[key];
    if (!item) return;
    delete list.items[key];
    const g = loadGh();
    g.deleted = Object.assign({}, g.deleted, { [key]: nowIso() }); // so a GitHub merge doesn't bring it back
    saveGh(g);
    saveList(list);
    toast(`Verwijderd: ${item.name || key}`, false, { label: 'Ongedaan maken', run: () => restoreItem(item) });
  }

  function restoreItem(item) {
    const list = loadList();
    if (!list.items[item.key]) list.items[item.key] = item;
    const g = loadGh();
    if (g.deleted) { delete g.deleted[item.key]; saveGh(g); }
    saveList(list);
    refreshButtons();
    toast(`Teruggezet: ${item.name || item.key}`);
  }

  const isDeal = (it) => !!dealReason(it);

  // Best earlier promotion in the price history: lowest price per item after the promo discount.
  function bestPastDeal(it) {
    const h = it.history || [];
    const curPromo = it.promo?.label || null;
    let best = null;
    const yearAgo = new Date(Date.now() - 365 * 86400000).toISOString();
    h.forEach((e, i) => {
      if (!e.promo || e.at < yearAgo) return;
      if (i === h.length - 1 && e.promo === curPromo) return; // the current promotion is not "earlier"
      const unit = pricePerItem(e.promo, e.price, e.originalPrice);
      if (!best || unit < best.unit) best = { ...e, unit };
    });
    return best;
  }

  // ---------- the same product at different shops ----------
  const groupId = (it) => it.group || it.key;
  // Rows of the panel: linked products together, cheapest item first.
  function groupItems(items) {
    const groups = new Map();
    for (const it of items) groups.set(groupId(it), [...(groups.get(groupId(it)) || []), it]);
    return [...groups.values()].map((g) => g.sort((a, b) => (itemPrice(a) ?? Infinity) - (itemPrice(b) ?? Infinity)));
  }

  function setLink(key, otherKey) {
    const list = loadList();
    const it = list.items[key], other = list.items[otherKey];
    if (!it) return;
    const old = it.group;
    delete it.group;
    if (other) it.group = other.group = other.group || `g${Date.now().toString(36)}`;
    const left = Object.values(list.items).filter((x) => old && x.group === old);
    if (left.length === 1) delete left[0].group;
    saveList(list);
    // The row gets a new id; keep it unfolded if it was.
    if ([old, key, otherKey].some((id) => id && openRows.has(id))) openRows.add(groupId(it));
  }

  const nameWords = (name) => new Set(String(name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f'’]/g, '')
    .split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !/^\d|^(ah|jumbo|dirk|plus|hema|de|het|een|met|in|en|ml|gr|kg|cl)$/.test(w)));
  // A product at another shop with nearly the same name, to suggest linking them.
  function likelySame(it, items) {
    const a = nameWords(it.name);
    let best = null;
    for (const o of items) {
      if (o.store === it.store || (it.group && it.group === o.group)) continue;
      const b = nameWords(o.name);
      const common = [...a].filter((w) => b.has(w)).length;
      const score = common / Math.min(a.size, b.size);
      if (common >= 2 && score >= 0.7 && (!best || score > best.score)) best = { item: o, score };
    }
    return best?.item || null;
  }

  // ---------- styles ----------
  if (!BACKGROUND) GM_addStyle(`
    .dw-host { position: relative !important; }
    .dw-btn { all: unset; box-sizing: border-box; position: absolute; top: 6px; left: 6px; z-index: 60;
      width: 30px; height: 30px; border-radius: 50%; background: #fff; border: 1px solid #c8c8c8; color: #666;
      font: 18px/28px system-ui, sans-serif; text-align: center; cursor: pointer; box-shadow: 0 1px 4px rgba(0,0,0,.25); }
    .dw-btn:hover { border-color: #888; color: #000; }
    .dw-btn.dw-on { background: #ffcc00; border-color: #d9a400; color: #000; }
    .dw-btn.dw-pdp { position: relative; top: 0; left: 0; display: inline-block; width: auto; height: auto;
      border-radius: 18px; padding: 6px 14px; margin: 8px 0; font: 600 14px/20px system-ui, sans-serif; }
    #dw-fab { border: 0; position: fixed; right: 18px; bottom: 18px; z-index: 2147483000; background: #1d1d1f; color: #fff;
      border-radius: 24px; padding: 10px 16px; font: 600 14px system-ui, sans-serif; cursor: pointer; box-shadow: 0 2px 10px rgba(0,0,0,.3); }
    #dw-fab b { background: #ffcc00; color: #000; border-radius: 10px; padding: 1px 7px; margin-left: 6px; }
    #dw-panel { position: fixed; right: 18px; bottom: 70px; z-index: 2147483001; width: min(560px, calc(100vw - 36px));
      max-height: 75vh; display: flex; flex-direction: column; background: #fff; color: #222; border-radius: 12px;
      box-shadow: 0 8px 30px rgba(0,0,0,.35); font: 13px/1.4 system-ui, sans-serif; overflow: hidden; }
    #dw-panel header { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; padding: 10px 12px; border-bottom: 1px solid #eee; }
    #dw-panel header h3 { margin: 0 auto 0 0; font-size: 15px; }
    #dw-panel button { font: inherit; border: 1px solid #ccc; background: #f6f6f6; border-radius: 6px; padding: 4px 8px; cursor: pointer; color: #222; }
    #dw-panel .dw-body { overflow: auto; padding: 4px 12px; }
    #dw-panel h4 { margin: 10px 0 2px; font-size: 12px; color: #595959; }
    #dw-panel .dw-row { border-bottom: 1px solid #f0f0f0; padding: 6px 0; }
    #dw-panel .dw-main { display: grid; grid-template-columns: 36px 1fr auto 28px; gap: 8px; align-items: center; }
    #dw-panel .dw-more { border: 0; background: none; padding: 6px; font-size: 14px; }
    #dw-panel .dw-details { margin: 6px 0 2px 44px; padding: 6px 8px; background: #f7f7f7; border-radius: 6px; }
    #dw-panel .dw-fields { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; margin-top: 4px; }
    #dw-panel .dw-fields select { font: inherit; font-size: 12px; max-width: 220px; }
    #dw-panel .dw-fields input { width: 64px; font: inherit; padding: 1px 3px; }
    #dw-panel .dw-err-text { color: #b00020; }
    #dw-panel .dw-row img { width: 36px; height: 36px; object-fit: contain; }
    #dw-panel .dw-row a { color: #222; text-decoration: none; font-weight: 600; }
    #dw-panel .dw-store { display: inline-block; font-size: 11px; font-weight: 700; padding: 0 6px; border-radius: 4px; color: #fff; margin-right: 4px; }
    #dw-panel .dw-promo { display: inline-block; background: #ff6600; color: #fff; border-radius: 4px; padding: 0 6px; font-size: 11px; margin-top: 2px; }
    #dw-panel .dw-deal { background: #fff8d6; }
    #dw-panel .dw-new { outline: 2px solid #ffcc00; outline-offset: -2px; border-radius: 6px; animation: dw-pulse 1.2s ease-out 2; }
    @keyframes dw-pulse { 0% { background: #fff3b0; } 100% { background: transparent; } }
    #dw-panel .dw-meta { color: #595959; font-size: 11px; }
    #dw-panel .dw-price { text-align: right; white-space: nowrap; }
    #dw-panel .dw-price s { color: #999; margin-right: 4px; }
    #dw-panel footer { padding: 6px 12px; border-top: 1px solid #eee; color: #595959; font-size: 11px; }
    #dw-toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); z-index: 2147483002; background: #1d1d1f;
      color: #fff; padding: 8px 14px; border-radius: 8px; font: 13px system-ui, sans-serif; opacity: 0; transition: opacity .2s; pointer-events: none; }
    #dw-toast.dw-action.dw-show { pointer-events: auto; }
    #dw-toast .dw-undo { all: unset; margin-left: 12px; color: #ffcc00; font-weight: 600; cursor: pointer; }
    #dw-toast .dw-undo:focus-visible { outline: 2px solid #ffcc00; outline-offset: 2px; }
    #dw-toast.dw-show { opacity: 1; } #dw-toast.dw-err { background: #b00020; }
  `);

  let toastTimer;
  function toast(msg, err, action) {
    if (BACKGROUND) { if (err) console.warn('[deal-watchlist]', msg); return; }
    let t = $('#dw-toast');
    if (!t) { t = document.createElement('div'); t.id = 'dw-toast'; document.body.appendChild(t); }
    t.textContent = msg;
    if (action) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'dw-undo';
      b.textContent = action.label;
      b.addEventListener('click', () => { t.classList.remove('dw-show'); action.run(); });
      t.appendChild(b);
    }
    t.classList.toggle('dw-action', !!action);
    t.classList.toggle('dw-err', !!err);
    t.classList.add('dw-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('dw-show'), action ? 8000 : 2500);
  }

  // ---------- buttons on cards and product pages ----------
  function swallow(e) { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); }

  function makeButton(getProduct, isPdp) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'dw-btn' + (isPdp ? ' dw-pdp' : '');
    ['pointerdown', 'mousedown', 'mouseup', 'touchstart'].forEach((ev) => b.addEventListener(ev, (e) => e.stopPropagation(), true));
    b.addEventListener('click', (e) => {
      swallow(e);
      let p = null;
      try { p = getProduct(); } catch (err) { /* reported below */ }
      if (!p || !p.productId) return toast('Kon dit product niet lezen (selector verouderd?)', true);
      const key = keyOf(p);
      if (loadList().items[key]) removeKey(key); else addProduct(p);
      refreshButtons();
    }, true);
    return b;
  }

  function paintButton(b) {
    const on = !!loadList().items[b.dataset.key];
    b.classList.toggle('dw-on', on);
    const pdp = b.classList.contains('dw-pdp');
    b.textContent = pdp ? (on ? '★ Op je watchlist' : '☆ Volg aanbiedingen voor dit product') : (on ? '★' : '☆');
    b.title = on ? 'Verwijder van watchlist' : 'Voeg toe aan watchlist';
  }

  function refreshButtons() {
    if (BACKGROUND) return;
    $$('.dw-btn').forEach(paintButton);
    updateFab();
  }

  const seenThisPage = new Set();
  function observePassively(p) {
    if (!p || !p.productId || p.price == null) return;
    const key = keyOf(p);
    if (seenThisPage.has(key)) return;
    const list = loadList();
    if (!list.items[key]) return;
    seenThisPage.add(key);
    if (needsPage(list.items[key], p)) return readPageSoon(key);
    if (recordObservation(list.items[key], p)) { saveList(list); scheduleNotify(); }
  }

  // Read the product page of a product you just saw on a tile, for the dates of its promotion.
  const pageQueue = new Set();
  let readingPages = false;
  async function readPageSoon(key) {
    const last = loadList().items[key]?.lastCheckedAt;
    if (last && Date.now() - new Date(last).getTime() < 30 * 60 * 1000) return;
    pageQueue.add(key);
    if (readingPages) return;
    readingPages = true;
    try {
      for (const k of pageQueue) {
        await sleep(2000 + Math.random() * 2000);
        const it = loadList().items[k];
        pageQueue.delete(k);
        if (!it) continue;
        let p = null;
        try { p = await fetchProduct(it); } catch (e) { continue; } // the next background check tries again
        const list = loadList();
        if (list.items[k] && recordObservation(list.items[k], p)) { saveList(list); scheduleNotify(); refreshButtons(); }
      }
    } finally { readingPages = false; }
  }

  function scan() {
    // product tiles
    for (const card of $$(SITE.cardSelector)) {
      if ($(':scope > .dw-btn', card)) continue;
      let p;
      try { p = SITE.parseCard(card); } catch (e) { continue; }
      if (!p || !p.productId) continue;
      card.classList.add('dw-host');
      const b = makeButton(() => { const q = SITE.parseCard(card); return q && { ...q, fromTile: true }; }, false);
      b.dataset.key = keyOf(p);
      if (SITE.btnPos) b.style.cssText = SITE.btnPos;
      card.appendChild(b);
      paintButton(b);
      observePassively({ ...p, fromTile: true });
    }
    // product detail page
    const u = new URL(location.href);
    if (SITE.isProductPage(u)) {
      const id = SITE.idFromUrl(u.href);
      const existing = $('.dw-btn.dw-pdp');
      if (existing && existing.dataset.key !== `${STORE}:${id}`) existing.remove();
      const anchor = SITE.pdpAnchor();
      if (anchor && id && !$('.dw-btn.dw-pdp')) {
        const b = makeButton(() => SITE.parseProductPage(document, location.href), true);
        b.dataset.key = `${STORE}:${id}`;
        anchor.insertAdjacentElement('afterend', b);
        paintButton(b);
      }
      if (id && (!SITE.ready || SITE.ready(document))) {
        try { observePassively(SITE.parseProductPage(document, location.href)); } catch (e) { /* ignore */ }
      }
    } else {
      $('.dw-btn.dw-pdp')?.remove();
    }
  }

  let lastHref = location.href, scanTimer;
  if (!BACKGROUND) new MutationObserver(() => {
    if (location.href !== lastHref) { lastHref = location.href; seenThisPage.clear(); }
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 300);
  }).observe(document.body, { childList: true, subtree: true });

  // ---------- floating button + panel ----------
  function updateFab() {
    let fab = $('#dw-fab');
    if (!fab) {
      fab = document.createElement('button');
      fab.type = 'button';
      fab.id = 'dw-fab';
      fab.addEventListener('click', togglePanel);
      document.body.appendChild(fab);
    }
    const items = Object.values(loadList().items);
    const deals = items.filter(isDeal).length;
    fab.innerHTML = `Watchlist <b>${items.length}</b>${deals ? ` <b style="background:#ff6600;color:#fff">${deals} deal${deals > 1 ? 's' : ''}</b>` : ''}`;
    if ($('#dw-panel')) renderPanel();
  }

  function togglePanel() {
    const p = $('#dw-panel');
    if (p) p.remove(); else renderPanel();
  }

  // After adding a product: open the panel, scroll to it and put the cursor on its "watch for" choice.
  function openAndFocus(key) {
    const it = loadList().items[key];
    if (!it) return;
    openRows.add(groupId(it));
    renderPanel(true);
    const row = $$('#dw-panel .dw-row').find((r) => r.dataset.row === groupId(it));
    if (!row) return;
    row.classList.add('dw-new');
    row.scrollIntoView({ block: 'nearest' });
    $$('select[data-watch]', row).find((e) => e.dataset.watch === key)?.focus();
  }

  // "2026-12-21 t/m 2026-12-27" -> "21 dec t/m 27 dec"
  function showDates(validity) {
    const { start, end } = promoDates(validity);
    const f = (d) => `${+d.slice(8)} ${MONTHS[+d.slice(5, 7) - 1]}`;
    if (!end) return start ? `vanaf ${f(start)}` : validity || '';
    return `${start ? f(start) + ' ' : ''}t/m ${f(end)}`;
  }
  function showTime(iso) {
    if (!iso) return '–';
    const d = new Date(iso);
    const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) / 86400000);
    const time = d.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
    return days === 0 ? `vandaag ${time}` : days === 1 ? `gisteren ${time}` : `${d.getDate()} ${MONTHS[d.getMonth()]} ${time}`;
  }

  // Redrawing replaces every field. So while you are typing a price or have a dropdown open, updates from
  // other tabs wait until you leave the field; force = the redraw follows from your own change.
  let renderWaiting = false;
  const openRows = new Set(); // rows with their details unfolded, by groupId
  const editing = (panel) => !!document.activeElement && panel.contains(document.activeElement) && /^(INPUT|SELECT)$/.test(document.activeElement.nodeName);
  function renderPanel(force) {
    let panel = $('#dw-panel');
    if (panel && !force && editing(panel)) { renderWaiting = true; return; }
    renderWaiting = false;
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'dw-panel';
      document.body.appendChild(panel);
      panel.addEventListener('click', onPanelClick);
      panel.addEventListener('change', onPanelChange);
      panel.addEventListener('focusout', () => setTimeout(() => { if (renderWaiting && $('#dw-panel')) renderPanel(); }));
    }
    const scrollTop = $('.dw-body', panel)?.scrollTop || 0;
    const focused = editing(panel) ? { ...document.activeElement.dataset } : null;
    const settings = loadSettings();
    const items = Object.values(loadList().items).sort((a, b) => a.store.localeCompare(b.store) || String(a.name).localeCompare(String(b.name)));
    const sections = { deals: [], soon: [], rest: [] };
    for (const g of groupItems(items)) sections[g.some(isDeal) ? 'deals' : g.some((it) => it.upcoming) ? 'soon' : 'rest'].push(g);
    const rows = [['deals', 'Deals'], ['soon', 'Binnenkort'], ['rest', 'Overig']].filter(([k]) => sections[k].length)
      .map(([k, title]) => `<h4>${title} (${sections[k].length})</h4>${sections[k].map((g) => renderRow(g, items)).join('')}`).join('');
    panel.innerHTML = `
      <header>
        <h3>Watchlist (${items.length})</h3>
        <button data-act="check">Prijzen checken</button>
        <button data-act="menu" title="Instellingen en meer">⚙</button>
        <button data-act="close" title="Sluiten (Esc)">✕</button>
      </header>
      <div class="dw-body">${rows || '<p>Nog niets. Klik op ☆ bij een product om het te volgen.</p>'}</div>
      <footer><label>Nieuwe producten: ${watchSelect('data-default-watch', settings.defaultWatch)}</label><br>Automatisch checken: ${settings.autoCheck ? `aan, elke ${settings.autoCheckHours} uur` : 'uit'} · laatste check ${settings.lastAutoCheck ? showTime(settings.lastAutoCheck) : 'nog niet'}<br>${pushStatus(settings)}<br>${ghStatus()} · script v${esc(typeof GM_info !== 'undefined' ? GM_info.script.version : '?')}</footer>`;
    $('.dw-body', panel).scrollTop = scrollTop;
    if (focused) $$('input, select', panel).find((e) => JSON.stringify({ ...e.dataset }) === JSON.stringify(focused))?.focus({ preventScroll: true });
  }

  const watchSelect = (attr, value) => `<select ${attr} title="Waarvoor wil je een melding?">${Object.entries(WATCH_OPTIONS).map(([k, o]) => `<option value="${k}" ${value === k ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
  const storeBadge = (it) => {
    const s = ADAPTERS[it.store] || { short: it.store, color: '#888' };
    return `<span class="dw-store" style="background:${s.color};${it.store === 'jumbo' ? 'color:#000' : ''}">${esc(s.short)}</span>`;
  };
  const productLink = (it) => `<a href="${/^https:\/\//.test(it.url || '') ? esc(it.url) : '#'}" target="_blank" rel="noopener">${esc(it.name || it.key)}</a>`;
  const checkFailed = (it) => !!it.lastError && (!it.lastSeenAt || it.lastCheckedAt > it.lastSeenAt);

  function promoLine(it) {
    let html = '';
    if (it.promo) {
      const u = itemPrice(it);
      html += `<div><span class="dw-promo" ${isDeal(it) ? '' : 'style="background:#767676" title="Aanbieding, maar niet wat je zoekt"'}>${esc(it.promo.label)}</span> <span class="dw-meta">${u != null && Math.abs(u - it.price) > 0.005 ? `≈ ${euro(u)} per stuk · ` : ''}${esc(showDates(it.promo.validity))}</span></div>`;
    }
    if (it.upcoming) {
      const { label, price, validity } = it.upcoming;
      const inLabel = price != null && [price.toFixed(2), price.toFixed(2).replace('.', ',')].some((t) => String(label).includes(t));
      html += `<div><span class="dw-promo" style="background:#fff;color:#555;border:1px dashed #999" title="Deze aanbieding is nog niet begonnen. Je krijgt een melding als hij ingaat en past bij je keuze.">binnenkort: ${esc(label)}${price != null && price !== it.price && !inLabel ? ` (wordt ${euro(price)})` : ''}</span> <span class="dw-meta">${esc(showDates(validity))}</span></div>`;
    }
    return html;
  }

  // One row: the product, or the cheapest of a few linked ones with the other shops below it.
  function renderRow(group, items) {
    const [it, ...others] = group;
    const id = groupId(it), open = openRows.has(id);
    const match = !it.group && !it.noLink ? likelySame(it, items) : null;
    return `<div class="dw-row ${group.some(isDeal) ? 'dw-deal' : ''}" data-row="${esc(id)}">
      <div class="dw-main">
        <img src="${/^https:\/\//.test(it.image || '') ? esc(it.image) : ''}" alt="" referrerpolicy="no-referrer">
        <div>${storeBadge(it)} ${productLink(it)}${it.unit ? `<span class="dw-meta"> · ${esc(it.unit)}</span>` : ''}
          ${promoLine(it)}
          ${checkFailed(it) ? `<div class="dw-meta dw-err-text">niet gelezen sinds ${showTime(it.lastSeenAt)}</div>` : ''}
          ${others.map((o) => `<div class="dw-meta">${storeBadge(o)} ${euro(itemPrice(o))}${o.promo ? ` (${esc(o.promo.label)})` : ''}${o.upcoming ? `, binnenkort: ${esc(o.upcoming.label)}` : ''}</div>`).join('')}
          ${match ? `<div class="dw-meta">Zelfde als ${esc(ADAPTERS[match.store]?.short || match.store)}: ${esc(match.name)}? <button data-link-yes="${esc(it.key)}" data-other="${esc(match.key)}">Koppel</button> <button data-link-no="${esc(it.key)}" data-other="${esc(match.key)}">Nee</button></div>` : ''}
        </div>
        <div class="dw-price">${it.originalPrice && it.originalPrice !== it.price ? `<s>${euro(it.originalPrice)}</s>` : ''}<b>${euro(it.price)}</b></div>
        <button class="dw-more" data-more="${esc(id)}" aria-expanded="${open}" title="${open ? 'Minder' : 'Meldingen, doelprijs en geschiedenis'}">${open ? '▾' : '▸'}</button>
      </div>
      ${open ? group.map((g) => renderDetails(g, group.length > 1, items)).join('') : ''}
    </div>`;
  }

  function renderDetails(it, named, items) {
    const best = bestPastDeal(it);
    const others = items.filter((o) => o.store !== it.store);
    const linked = it.group && others.find((o) => o.group === it.group);
    return `<div class="dw-details">
      ${named ? `<div>${storeBadge(it)} ${productLink(it)}</div>` : ''}
      <div class="dw-meta">${best ? `beste eerdere deal: ${esc(best.promo)}, ${euro(best.price)}${Math.abs(best.unit - best.price) > 0.005 ? ` (≈ ${euro(best.unit)} per stuk)` : ''} op ${new Date(best.at).toLocaleDateString('nl-NL')}` : 'beste eerdere deal: nog niet bekend'}</div>
      <div class="dw-meta">laagste ${euro(it.lowestPrice)} · prijs van ${showTime(it.lastSeenAt)}</div>
      ${checkFailed(it) ? `<div class="dw-meta dw-err-text">check ${showTime(it.lastCheckedAt)} mislukt: ${esc(it.lastError)}${visitHelps(it) && it.lastError !== AH_VISIT_NEEDED ? `; wordt opnieuw geprobeerd zodra je ${esc(ADAPTERS[it.store].host.replace('www.', ''))} opent` : ''}</div>` : ''}
      <div class="dw-fields">
        <label>melding bij ${watchSelect(`data-watch="${esc(it.key)}"`, it.watchFor || 'any')}</label>
        <label title="Ook een melding als één stuk, met de aanbieding meegerekend, op of onder dit bedrag komt">of per stuk onder € <input type="number" step="0.01" min="0" data-target="${esc(it.key)}" value="${esc(it.targetPrice ?? '')}"></label>
        ${others.length ? `<label>zelfde als <select data-link="${esc(it.key)}"><option value="">geen</option>${others.map((o) => `<option value="${esc(o.key)}" ${o === linked ? 'selected' : ''}>${esc(ADAPTERS[o.store]?.short || o.store)}: ${esc(o.name)}</option>`).join('')}</select></label>` : ''}
        <button data-remove="${esc(it.key)}">Verwijder</button>
      </div>
    </div>`;
  }

  function pushStatus(settings) {
    const red = (t) => `<span style="color:#b00020">${t}</span>`;
    if (!settings.notify) return red('Meldingen: uit');
    if (!settings.ntfyTopic) return red('Meldingen naar je telefoon: niet ingesteld (⚙ → ntfy instellen)');
    if (settings.ntfyError) return red(`Meldingen naar je telefoon: laatste poging mislukt (${esc(settings.ntfyError)}), wordt opnieuw geprobeerd`);
    return 'Meldingen naar je telefoon: aan';
  }

  function onPanelClick(e) {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.dataset.more) {
      const id = t.dataset.more;
      if (!openRows.delete(id)) openRows.add(id);
      renderPanel(true);
      $$('#dw-panel [data-more]').find((b) => b.dataset.more === id)?.focus({ preventScroll: true });
      return;
    }
    if (t.dataset.linkYes) { setLink(t.dataset.linkYes, t.dataset.other); toast('Gekoppeld: de goedkoopste staat bovenaan'); renderPanel(true); return; }
    if (t.dataset.linkNo) {
      const list = loadList();
      for (const k of [t.dataset.linkNo, t.dataset.other]) if (list.items[k]) list.items[k].noLink = true;
      saveList(list);
      renderPanel(true);
      return;
    }
    if (t.dataset.remove) { removeKey(t.dataset.remove); refreshButtons(); return; }
    ({ check: () => checkAll(), menu: openMenu, close: togglePanel }[t.dataset.act] || (() => {}))();
  }

  // After the browser has finished moving the focus.
  const redrawAfterChange = () => setTimeout(() => { if ($('#dw-panel')) renderPanel(true); updateFab(); });

  function onPanelChange(e) {
    if (e.target.dataset.defaultWatch != null) {
      const s = loadSettings();
      s.defaultWatch = e.target.value;
      saveSettings(s);
      toast(`Nieuwe producten: ${WATCH_OPTIONS[s.defaultWatch].label}`);
      return;
    }
    if (e.target.dataset.link) { setLink(e.target.dataset.link, e.target.value); redrawAfterChange(); return; }
    const wkey = e.target.dataset.watch;
    if (wkey) {
      const list = loadList();
      if (!list.items[wkey]) return;
      list.items[wkey].watchFor = e.target.value;
      list.items[wkey].lastAlertKey = null;
      saveList(list);
      toast(`Melding bij: ${WATCH_OPTIONS[e.target.value].label}`);
      scheduleNotify();
      redrawAfterChange();
      return;
    }
    const key = e.target.dataset.target;
    if (!key) return;
    const list = loadList();
    if (!list.items[key]) return;
    const v = parseFloat(String(e.target.value).replace(',', '.'));
    list.items[key].targetPrice = Number.isFinite(v) ? v : null;
    list.items[key].lastAlertKey = null;
    saveList(list);
    toast('Doelprijs opgeslagen');
    scheduleNotify();
    redrawAfterChange();
  }


  // ---------- GitHub sync (backup of the list and its price history) ----------
  // watchlist.json holds the products and your choices, not the prices, so price updates while browsing don't cause commits.
  const loadGh = () => Object.assign({}, GH_DEFAULT, GM_getValue(GH_KEY, {}));
  const saveGh = (g) => GM_setValue(GH_KEY, g);

  function compactJson() {
    const items = {};
    for (const it of Object.values(loadList().items).sort((a, b) => a.key.localeCompare(b.key))) {
      items[it.key] = { key: it.key, store: it.store, productId: it.productId, name: it.name || null, url: it.url, targetPrice: it.targetPrice ?? null, watchFor: it.watchFor || 'any', ...(it.group ? { group: it.group } : {}) };
    }
    return JSON.stringify({ version: 1, items }, null, 2) + '\n';
  }

  function ghStatus() {
    const g = loadGh();
    if (!g.token) return 'GitHub-sync: niet gekoppeld (⚙ → GitHub koppelen)';
    if (!g.lastError && g.lastHistoryError) return `GitHub-sync: <span style="color:#b00020">prijsgeschiedenis: ${esc(g.lastHistoryError)}</span>`;
    if (!g.lastError && g.lastDealsError) return `GitHub-sync: <span style="color:#b00020">deals voor telefoon: ${esc(g.lastDealsError)}</span>`;
    if (g.lastError) return `GitHub-sync: <span style="color:#b00020">${esc(g.lastError)}</span>`;
    return `GitHub-sync: ${esc(g.repo)} · laatst ${g.lastSyncAt ? showTime(g.lastSyncAt) : 'nog niet'}`;
  }

  function ghApi(method, url, token, body) {
    return new Promise((resolve, reject) => GM_xmlhttpRequest({
      // GitHub lets browsers cache file reads for 60 s; a cached (old) version makes the next save fail with a conflict.
      method, url: method === 'GET' ? `${url}${url.includes('?') ? '&' : '?'}_=${Date.now()}` : url, timeout: 20000, nocache: true,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Cache-Control': 'no-cache', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      data: body ? JSON.stringify(body) : undefined,
      onload: (r) => { let j = null; try { j = JSON.parse(r.responseText); } catch (e) { /* empty */ } resolve({ status: r.status, json: j }); },
      onerror: () => reject(new Error('netwerkfout')),
      ontimeout: () => reject(new Error('timeout')),
    }));
  }

  const toBase64 = (str) => {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  };

  let syncTimer = null, syncing = false;
  function scheduleSync() {
    if (!loadGh().token) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => syncNow(false).then(readExtras).then(readPoints).then(syncDeals), 4000);
  }

  const fromBase64 = (b64) => new TextDecoder().decode(Uint8Array.from(atob(String(b64).replace(/\s/g, '')), (c) => c.charCodeAt(0)));

  // Products that are in GitHub but not here (added on another computer, or a fresh install)
  // are copied in, unless you removed them here. Settings you made here win.
  function mergeRemote(remoteText) {
    let remote;
    try { remote = JSON.parse(remoteText); } catch (e) { return 0; }
    const list = loadList();
    const deleted = loadGh().deleted || {};
    let added = 0;
    for (const [k, it] of Object.entries(remote.items || {})) {
      if (list.items[k] || deleted[k] || !it || !it.store || !it.productId || !it.url) continue;
      list.items[k] = {
        key: k, store: it.store, productId: it.productId, name: it.name || null, url: it.url,
        targetPrice: it.targetPrice ?? null, watchFor: it.watchFor || 'any', ...(it.group ? { group: it.group } : {}), history: [], addedAt: nowIso(),
      };
      added++;
    }
    if (added) { GM_setValue(LIST_KEY, list); toast(`${added} product${added > 1 ? 'en' : ''} van GitHub teruggezet`); }
    return added;
  }

  async function syncNow(force, pull) {
    const g = loadGh();
    if (!g.token || syncing) return;
    if (!force && !pull && compactJson() === g.lastJson) return;
    syncing = true;
    const url = `https://api.github.com/repos/${g.repo}/contents/${g.path}`;
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await sleep(2000 * attempt);
        const cur = await ghApi('GET', url, g.token);
        if (cur.status === 401) throw new Error('token ongeldig of verlopen');
        if (cur.status !== 200 && cur.status !== 404) throw new Error(`GitHub ${cur.status}${cur.json?.message ? ': ' + cur.json.message : ''}`);
        const remoteText = cur.status === 200 && cur.json?.content ? fromBase64(cur.json.content) : null;
        if (remoteText && mergeRemote(remoteText)) refreshButtons();
        saveGh(Object.assign(loadGh(), { lastPullAt: nowIso() }));
        const json = compactJson();
        if (json === remoteText) { // nothing to send
          saveGh(Object.assign(loadGh(), { lastJson: json, lastSyncAt: nowIso(), lastError: null }));
          if (force) toast('Watchlist is al gelijk met GitHub');
          return;
        }
        const n = Object.keys(JSON.parse(json).items).length;
        const res = await ghApi('PUT', url, g.token, {
          message: `Update watchlist from userscript (${n} products)`,
          content: toBase64(json),
          ...(cur.status === 200 ? { sha: cur.json.sha } : {}),
        });
        if (res.status === 200 || res.status === 201) {
          saveGh(Object.assign(loadGh(), { lastJson: json, lastSyncAt: nowIso(), lastError: null }));
          if (force) toast('Watchlist naar GitHub gestuurd');
          return;
        }
        if (res.status !== 409 && res.status !== 422) throw new Error(`GitHub ${res.status}${res.json?.message ? ': ' + res.json.message : ''}`);
        // 409/422 = file changed in between; fetch the new sha and try once more.
      }
      throw new Error('GitHub-conflict, probeer later opnieuw');
    } catch (e) {
      saveGh(Object.assign(loadGh(), { lastError: e.message || String(e) }));
      toast(`GitHub-sync mislukt: ${e.message || e}`, true);
    } finally {
      syncing = false;
      if ($('#dw-panel')) renderPanel();
    }
  }

  // history.json: price history, saved once a day. Histories from GitHub and from this browser are combined, so it
  // comes back after a reinstall. Products you removed stay in the file until their history is a year old.
  let syncingHistory = false;
  async function syncHistory() {
    const g = loadGh();
    const since = (iso) => (iso ? Date.now() - new Date(iso).getTime() : Infinity);
    if (!g.token || syncingHistory || since(g.lastHistoryAt) < 24 * 3600 * 1000 || (g.lastHistoryError && since(g.lastHistoryTry) < 3600 * 1000)) return;
    syncingHistory = true;
    const url = `https://api.github.com/repos/${g.repo}/contents/history.json`;
    try {
      const cur = await ghApi('GET', url, g.token);
      if (cur.status !== 200 && cur.status !== 404) throw new Error(`GitHub ${cur.status}`);
      let remote = {}, remoteText = null;
      if (cur.status === 200) {
        if (!cur.json?.content) throw new Error('history.json niet leesbaar');
        remoteText = fromBase64(cur.json.content);
        remote = JSON.parse(remoteText).items || {};
      }
      const yearAgo = new Date(Date.now() - 365 * 86400000).toISOString();
      const list = loadList();
      const out = {};
      let restored = false;
      for (const key of [...new Set([...Object.keys(remote), ...Object.keys(list.items)])].sort()) {
        const it = list.items[key];
        const own = it?.history || [];
        const known = new Set(own.map((h) => h.at));
        const extra = (Array.isArray(remote[key]) ? remote[key] : []).filter((h) => h && h.at && h.price != null && !known.has(h.at));
        const all = [...own, ...extra].filter((h) => h.at >= yearAgo).sort((a, b) => a.at.localeCompare(b.at)).slice(-HISTORY_MAX);
        if (all.length) out[key] = all;
        if (it && all.length && extra.some((h) => all.includes(h))) {
          it.history = all;
          it.lowestPrice = Math.min(it.lowestPrice ?? Infinity, ...all.map((h) => h.price));
          restored = true;
        }
      }
      if (restored) { GM_setValue(LIST_KEY, list); refreshButtons(); }
      const text = JSON.stringify({ version: 1, items: out }, null, 1) + '\n';
      if (text !== remoteText) {
        const res = await ghApi('PUT', url, g.token, { message: 'Update price history from userscript', content: toBase64(text), ...(cur.status === 200 ? { sha: cur.json.sha } : {}) });
        if (res.status !== 200 && res.status !== 201) throw new Error(`GitHub ${res.status}`);
      }
      saveGh(Object.assign(loadGh(), { lastHistoryAt: nowIso(), lastHistoryTry: nowIso(), lastHistoryError: null }));
    } catch (e) {
      saveGh(Object.assign(loadGh(), { lastHistoryTry: nowIso(), lastHistoryError: e.message || String(e) }));
    } finally { syncingHistory = false; }
  }

  // A second call while the first is still busy waits for that one, so deals.json is never sent just before the answer arrives.
  const shared = (fn) => { let busy = null; return () => (busy ??= fn().finally(() => { busy = null; })); };
  // Personal pages are read every few minutes while you are on the page itself, and otherwise at most once an hour.
  const readBefore = (old, onPage) => !!old.triedAt && Date.now() - new Date(old.triedAt).getTime() < (onPage ? 1 : old.error ? 15 : 60) * 60 * 1000;

  // Jumbo's personal offers ("Extra's aanbiedingen"), for the Shop Cards app. Jumbo only gives them while you are signed
  // in, so they are read in a jumbo.com tab, with the read-only query Jumbo's own page uses. Never unpacks offers for you.
  const EXTRAS_QUERY = `query CustomerPromotions { customerPromotions { ${['currentWeek', 'nextWeek'].map((w) => `${w} {
    id title description percentageDiscount eurosDiscount extraMoneyAmount minimumSpent
    startDate expirationDate personalizedStartDate personalizedEndDate packingState }`).join(' ')} } }`;

  // The same text as on Jumbo's page.
  function extrasLabel(p) {
    const n = p.minimumSpent > 1 ? p.minimumSpent : 1, pct = p.percentageDiscount, amount = (v) => Number(v).toFixed(2).replace('.', ',');
    const bij = n > 1 ? ` bij ${n} stuks` : '';
    if (pct > 0) {
      const fixed = { '25-2': '2e halve prijs', '50-2': '1+1 gratis', '33-3': '2+1 gratis', '25-4': '3+1 gratis', '50-4': '2+2 gratis', '40-5': '3+2 gratis', '30-10': '7+3 gratis' };
      return fixed[`${pct}-${n}`] || (pct >= 100 && n === 1 ? 'gratis' : `${pct}% korting${bij}`);
    }
    if (p.extraMoneyAmount > 0) return `${n > 1 ? `${n} ` : ''}voor ${amount(p.extraMoneyAmount)}`;
    if (p.eurosDiscount > 0) return `€${amount(p.eurosDiscount)} korting${bij}`;
    return null;
  }

  // Your HEMA points: "je hebt 44 punten gespaard" on your account page. Signed out, HEMA sends you to its login site instead.
  const readPoints = shared(async () => {
    if (STORE !== 'hema' || !loadGh().token) return;
    const old = GM_getValue(POINTS_KEY, null) || {};
    if (readBefore(old, /^\/(mijn-hema|pas)\b/.test(location.pathname))) return;
    try {
      const r = await fetch('/mijn-hema/account', { credentials: 'include', signal: AbortSignal.timeout(20000) });
      const m = r.ok && textOf(new DOMParser().parseFromString(await r.text(), 'text/html').body).match(/je hebt\s+(\d[\d.]*)\s+punt(?:en)?\s+gespaard/i);
      if (!m) throw new Error('geen punten gevonden op je HEMA-account');
      GM_setValue(POINTS_KEY, { triedAt: nowIso(), readAt: nowIso(), error: null, points: +m[1].replace(/\./g, '') });
    } catch (e) {
      GM_setValue(POINTS_KEY, { ...old, triedAt: nowIso(), error: e.message || String(e) }); // signed out: keep what was read before
    }
  });

  const readExtras = shared(async () => {
    if (STORE !== 'jumbo' || !loadGh().token) return;
    const old = GM_getValue(EXTRAS_KEY, null) || {};
    const onPage = /^\/(aanbiedingen\/aanbiedingen-voor-jou|extras)\b/.test(location.pathname); // you may just have unpacked them
    if (readBefore(old, onPage)) return;
    try {
      const r = await fetch('/api/graphql', {
        method: 'POST', credentials: 'include', signal: AbortSignal.timeout(20000),
        headers: { 'content-type': 'application/json', 'apollographql-client-name': 'deal-watchlist', 'apollographql-client-version': '1' },
        body: JSON.stringify({ operationName: 'CustomerPromotions', variables: {}, query: EXTRAS_QUERY }),
      });
      const found = (await r.json())?.data?.customerPromotions;
      if (!Array.isArray(found?.currentWeek)) throw new Error('niet ingelogd bij Jumbo, of Jumbo gaf geen antwoord');
      const day = (iso) => { const d = new Date(iso ?? NaN); return isNaN(d) ? null : today(d); };
      const plain = (html) => textOf(new DOMParser().parseFromString(String(html || ''), 'text/html').body) || null;
      const isPacked = (p) => p.packingState === 'PACKED';
      // Like Jumbo's page, only UNPACKED ones: the answer also has NONPACKED entries ("Kaas", "Extra punten kado") without a discount.
      const rows = (list) => (list || []).filter((p) => p?.title && p.packingState === 'UNPACKED').map((p) => ({
        name: plain(p.title), info: plain(p.description), promo: extrasLabel(p),
        start: day(p.personalizedStartDate ?? p.startDate), end: day(p.personalizedEndDate ?? p.expirationDate),
      })).sort((a, b) => a.name.localeCompare(b.name));
      GM_setValue(EXTRAS_KEY, {
        triedAt: nowIso(), readAt: nowIso(), error: null,
        deals: rows(found.currentWeek), upcoming: rows(found.nextWeek), packed: found.currentWeek.filter(isPacked).length,
      });
    } catch (e) {
      GM_setValue(EXTRAS_KEY, { ...old, triedAt: nowIso(), error: e.message || String(e) }); // signed out: keep what was read before
    }
  });

  // deals.json: the current and announced AH deals, your personal Jumbo offers and your HEMA points, for the Shop Cards app on the phone. The app only reads this file, so
  // the rules for what counts as a deal stay here.
  function dealsForPhone() {
    const items = Object.values(loadList().items).filter((it) => it.store === 'ah' && it.name).sort((a, b) => a.key.localeCompare(b.key));
    const cents = (v) => (v == null ? null : Math.round(v * 100) / 100);
    const row = (it, promo, price, originalPrice) => ({
      name: it.name, promo: promo?.label ?? null, price: cents(price),
      itemPrice: cents(promo ? pricePerItem(promo.label, price, originalPrice) : price), ...promoDates(promo?.validity),
    });
    // "Read" = when at least half of the AH products had been read, so one product seen in passing doesn't make the list look fresh.
    const seen = items.map((it) => it.lastSeenAt || '').sort().reverse();
    return {
      readAt: seen[Math.ceil(seen.length / 2) - 1] || null,
      deals: items.filter(isDeal).map((it) => row(it, it.promo, it.price, it.originalPrice)),
      upcoming: items.filter((it) => it.upcoming).map((it) => {
        const u = it.upcoming, price = u.price ?? it.price;
        const originalPrice = price != null && it.price != null && price < it.price ? it.price : null;
        return { ...row(it, u, price, originalPrice), wanted: !!dealReason({ ...it, price, originalPrice, promo: { label: u.label } }) };
      }),
    };
  }

  // Saved when the deals change, and otherwise at most every 6 hours to pass on when AH was last read.
  // `extras` and `hema` are only there once Jumbo's personal offers and your HEMA points have been read.
  let syncingDeals = false;
  async function syncDeals() {
    const g = loadGh();
    const since = (iso) => (iso ? Date.now() - new Date(iso).getTime() : Infinity);
    if (!g.token || syncingDeals || since(g.lastDealsTry) < (g.lastDealsError ? 15 : 2) * 60 * 1000) return;
    const { readAt, ...content } = dealsForPhone();
    const x = GM_getValue(EXTRAS_KEY, null);
    const extras = x?.readAt ? { deals: x.deals, upcoming: x.upcoming, packed: x.packed } : null;
    const p = GM_getValue(POINTS_KEY, null);
    const hema = p?.readAt ? { points: p.points } : null;
    const deals = JSON.stringify({ ...content, ...(extras && { extras }), ...(hema && { hema }) });
    const readTimes = [readAt, extras && x.readAt, hema && p.readAt].filter(Boolean).join(' ') || null;
    if (deals === g.lastDeals && (readTimes === g.lastDealsReadAt || since(g.lastDealsAt) < 6 * 3600 * 1000)) return;
    syncingDeals = true;
    saveGh(Object.assign(loadGh(), { lastDealsTry: nowIso() }));
    const url = `https://api.github.com/repos/${g.repo}/contents/deals.json`;
    const text = JSON.stringify({ version: 1, store: 'ah', readAt, ...content, ...(extras && { extras: { readAt: x.readAt, ...extras } }), ...(hema && { hema: { readAt: p.readAt, ...hema } }) }, null, 1) + '\n';
    try {
      for (let attempt = 0; ; attempt++) {
        const cur = await ghApi('GET', url, g.token);
        if (cur.status !== 200 && cur.status !== 404) throw new Error(`GitHub ${cur.status}`);
        const res = await ghApi('PUT', url, g.token, { message: 'Update deals from userscript', content: toBase64(text), ...(cur.status === 200 ? { sha: cur.json.sha } : {}) });
        if (res.status === 200 || res.status === 201) break;
        // 409/422 = another file was saved at the same moment
        if (attempt >= 2 || (res.status !== 409 && res.status !== 422)) throw new Error(`GitHub ${res.status}`);
        await sleep(2000 * (attempt + 1));
      }
      saveGh(Object.assign(loadGh(), { lastDeals: deals, lastDealsReadAt: readTimes, lastDealsAt: nowIso(), lastDealsError: null }));
    } catch (e) {
      saveGh(Object.assign(loadGh(), { lastDealsError: e.message || String(e) }));
    } finally { syncingDeals = false; }
  }

  function connectGithub() {
    const g = loadGh();
    const repo = prompt('GitHub-repository (eigenaar/naam):', g.repo);
    if (repo == null) return;
    const token = prompt('Plak je fine-grained GitHub-token (alleen "Contents: Read and write" op deze repository).\nLaat leeg om de koppeling te verwijderen.', '');
    if (token == null) return;
    saveGh(Object.assign(g, { repo: repo.trim() || GH_DEFAULT.repo, token: token.trim(), lastJson: null, lastError: null, lastHistoryAt: null, lastHistoryTry: null, lastHistoryError: null,
      lastDeals: null, lastDealsAt: null, lastDealsTry: null, lastDealsError: null }));
    if (token.trim()) { toast('GitHub gekoppeld, watchlist wordt gestuurd…'); syncNow(true).then(syncHistory).then(syncDeals); } else toast('GitHub-koppeling verwijderd');
  }

  // ---------- price checks + alerts ----------
  function gmGet(url) {
    return new Promise((resolve, reject) => GM_xmlhttpRequest({
      method: 'GET', url, timeout: 20000,
      onload: (r) => (r.status >= 200 && r.status < 300 ? resolve(r.responseText) : reject(new Error(`HTTP ${r.status} (van een andere site)`))),
      onerror: () => reject(new Error('netwerkfout')),
      ontimeout: () => reject(new Error('timeout')),
    }));
  }

  // For sites that render in the browser (PLUS): load the page in a hidden same-origin frame.
  function renderInFrame(url, adapter) {
    return new Promise((resolve, reject) => {
      const f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;width:1024px;height:800px;left:-10000px;top:0;visibility:hidden;';
      f.src = url;
      const started = Date.now();
      const done = (fn, v) => { clearInterval(iv); f.remove(); fn(v); };
      const iv = setInterval(() => {
        try {
          const d = f.contentDocument;
          if (d && d.readyState !== 'loading' && adapter.ready(d)) return done(resolve, d.cloneNode(true));
        } catch (e) { return done(reject, e); }
        if (Date.now() - started > 25000) done(reject, new Error('timeout'));
      }, 500);
      document.body.appendChild(f);
    });
  }

  // Only used when the request came from another site; on ah.nl itself visiting AH is no solution.
  const AH_VISIT_NEEDED = 'AH vroeg om een beveiligingscheck; wordt gecheckt zodra je ah.nl opent';
  // A shop can refuse requests that come from another site (AH shows a security page, Jumbo drops the connection).
  // These errors only come from such requests, so then the product is read again as soon as you are on the shop's own site.
  const visitHelps = (it) => !!ADAPTERS[it.store]?.fetchable
    && (it.lastError === AH_VISIT_NEEDED || /^(netwerkfout|timeout)$|\(van een andere site\)$/.test(it.lastError || ''));
  // The page as the shop's own site gets it. Has a time limit: one request without an answer would block every later check.
  async function ownSiteGet(url) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 20000);
    try {
      const r = await fetch(url, { credentials: 'include', signal: stop.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) {
      throw new Error(stop.signal.aborted ? 'geen antwoord van de site' : /^HTTP/.test(e.message) ? e.message : 'de site weigerde het verzoek of er was geen verbinding');
    } finally { clearTimeout(timer); }
  }

  async function fetchProduct(it) {
    const a = ADAPTERS[it.store];
    if (a.fetchable) {
      // On the shop's own site, read the page like the site itself does (with your normal session there).
      const html = await (it.store === STORE ? ownSiteGet(it.url) : gmGet(it.url));
      const doc = new DOMParser().parseFromString(html, 'text/html');
      if (it.store === 'ah' && html.length < 20000 && !doc.title) throw new Error(STORE === 'ah' ? 'AH vroeg om een beveiligingscheck; wordt later opnieuw geprobeerd' : AH_VISIT_NEEDED);
      const p = a.parseProductPage(doc, it.url);
      if (!p || p.price == null) {
        // Say what the shop sent instead, e.g. a block page or a "product not available" page.
        const title = (doc.title || doc.querySelector('h1')?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60);
        throw new Error(`prijs niet gevonden${title ? ` (pagina: ${title})` : ''}`);
      }
      return p;
    }
    if (it.store === STORE && a.ready) return a.parseProductPage(await renderInFrame(it.url, a), it.url);
    return undefined; // cannot check from this site
  }

  // Products that can be read from this site and were not read in the last autoCheckHours.
  // Per product, so a check that was cut off (you closed the tab) continues where it stopped.
  const canCheckHere = (it) => BROWSER_STORES.has(it.store) && (ADAPTERS[it.store]?.fetchable || it.store === STORE);
  function dueKeys() {
    const maxAge = loadSettings().autoCheckHours * 3600 * 1000;
    return Object.values(loadList().items).filter((it) => canCheckHere(it) && (
      !it.lastCheckedAt || Date.now() - new Date(it.lastCheckedAt).getTime() > maxAge
      || (it.store === STORE && visitHelps(it)))).map((it) => it.key);
  }

  const LOCK_MS = 3 * 60 * 1000; // refreshed after every product, so an older lock belongs to a closed tab
  let checking = false;
  // silent: no messages on the page. all: also products that were read recently.
  async function checkAll({ silent = false, all = true, ignoreLock = false } = {}) {
    if (checking) { if (!silent) toast('Er loopt al een check'); return; }
    const lock = GM_getValue(LOCK_KEY, 0);
    if (!ignoreLock && Date.now() - lock < LOCK_MS) { if (!silent) toast('Er loopt al een check in een ander tabblad'); return; }
    checking = true;
    GM_setValue(LOCK_KEY, Date.now());
    const keys = all ? Object.keys(loadList().items) : dueKeys();
    let ok = 0, skipped = 0, ahBlocked = null;
    let failedKeys = [];
    // Spread requests per shop like a person clicking through (AH refuses quick series of page loads).
    const pause = (store) => sleep(store === 'ah' ? 6000 + Math.random() * 4000 : 1500 + Math.random() * 1000);
    // Reads one product and stores the result. Returns true (read), false (failed) or null (nothing requested).
    async function checkOne(key) {
      const it = loadList().items[key];
      if (!it) return null;
      let p = null, err = it.store === 'ah' ? ahBlocked : null;
      const requested = !err;
      if (!err) {
        try {
          p = await fetchProduct(it);
          if (p === undefined) { skipped++; return null; }
        } catch (e) { err = e.message || String(e); }
      }
      // Once AH asks for a security check it does so for every product: stop asking for the others.
      if (it.store === 'ah' && err && /beveiligingscheck/.test(err)) ahBlocked = err;
      const list = loadList();
      const cur = list.items[key];
      if (cur) {
        if (err) { cur.lastError = err; cur.lastCheckedAt = nowIso(); } else recordObservation(cur, p);
        saveList(list);
      }
      GM_setValue(LOCK_KEY, Date.now());
      if (err) failedKeys.push(key); else ok++;
      if (requested) await pause(it.store);
      return !err;
    }
    try {
      for (const [i, key] of keys.entries()) {
        if (!silent) toast(`Checken ${i + 1}/${keys.length}…`);
        await checkOne(key);
      }
      // Try failed products once more after a minute.
      const retry = failedKeys.filter((k) => !(ahBlocked && loadList().items[k]?.store === 'ah'));
      if (retry.length) {
        failedKeys = failedKeys.filter((k) => !retry.includes(k));
        await sleep(60000);
        for (const key of retry) await checkOne(key);
      }
    } finally {
      GM_setValue(LOCK_KEY, 0);
      checking = false;
    }
    const s = loadSettings();
    s.lastAutoCheck = nowIso();
    saveSettings(s);
    notifyDeals().then(sendReports);
    refreshButtons();
    const fail = failedKeys.length;
    if (!silent) toast(`Klaar: ${ok} bijgewerkt${fail ? `, ${fail} mislukt` : ''}${skipped ? `, ${skipped} PLUS-producten worden gecheckt als je op plus.nl bent` : ''}`, fail > 0);
  }
  window.addEventListener('pagehide', () => { if (checking) GM_setValue(LOCK_KEY, 0); });

  const postNtfy = (topic, { title, body, tags, click, priority }) => new Promise((resolve) => GM_xmlhttpRequest({
    method: 'POST', timeout: 20000,
    url: `https://ntfy.sh/${encodeURIComponent(topic)}?title=${encodeURIComponent(title)}`,
    headers: { Tags: tags, ...(priority ? { Priority: priority } : {}), ...(click ? { Click: click } : {}) },
    data: body,
    onload: (r) => resolve(r.status >= 200 && r.status < 300 ? null : `ntfy gaf fout ${r.status}`),
    onerror: () => resolve('geen verbinding'),
    ontimeout: () => resolve('geen antwoord'),
  }));

  // A deal only counts as reported once ntfy has accepted the push; until then it is tried again every few minutes.
  const alertKey = (it) => `${it.promo?.label || ''}|${it.price}`;
  let sending = false;
  async function notifyDeals() {
    if (sending) return;
    const settings = loadSettings();
    const list = loadList();
    let changed = false;
    const fresh = [];
    for (const it of Object.values(list.items)) {
      if (isDeal(it)) { if (it.lastAlertKey !== alertKey(it)) fresh.push(it); }
      else if (it.lastAlertKey || it.shownAlertKey) { it.lastAlertKey = it.shownAlertKey = null; changed = true; }
    }
    const busy = Date.now() - GM_getValue(ALERT_LOCK_KEY, 0) < 60 * 1000; // another tab is sending
    if (!fresh.length || !settings.notify || busy) { if (changed) saveList(list); return; }
    GM_setValue(ALERT_LOCK_KEY, Date.now());
    // For a linked product: what one item costs at the other shops.
    const elsewhere = (it) => {
      const others = Object.values(list.items).filter((o) => it.group && o.group === it.group && o !== it && o.price != null);
      return others.length ? `; per stuk ${euro(itemPrice(it))}, ${others.map((o) => `${ADAPTERS[o.store]?.short || o.store} ${euro(itemPrice(o))}`).join(', ')}` : '';
    };
    const line = (it) => `${ADAPTERS[it.store]?.short || it.store}: ${it.name} ${euro(it.price)}${it.promo ? ` (${[it.promo.label, showDates(it.promo.validity)].filter(Boolean).join(', ')})` : ''}${elsewhere(it)}`;
    const unseen = fresh.filter((it) => it.shownAlertKey !== alertKey(it));
    for (const it of unseen) it.shownAlertKey = alertKey(it);
    if (changed || unseen.length) saveList(list);
    if (unseen.length) {
      GM_notification({
        title: unseen.length === 1 ? 'Deal op je watchlist' : `${unseen.length} deals op je watchlist`,
        text: unseen.slice(0, 5).map(line).join('\n') + (unseen.length > 5 ? `\n+${unseen.length - 5} meer` : ''),
        timeout: 15000,
        onclick: () => { window.focus(); if (BACKGROUND) window.open(unseen.length === 1 ? unseen[0].url : 'https://www.ah.nl/', '_blank'); else if (!$('#dw-panel')) renderPanel(); },
      });
    }
    if (settings.ntfyTopic) {
      sending = true;
      const error = await postNtfy(settings.ntfyTopic, {
        title: fresh.length === 1 ? `Deal: ${fresh[0].name}` : `${fresh.length} nieuwe deals`,
        body: fresh.map(line).join('\n'), tags: 'shopping_cart', click: fresh.length === 1 ? fresh[0].url : null,
      });
      sending = false;
      if (error) toast(`Melding naar je telefoon mislukt: ${error}`, true);
      else {
        const now = loadList();
        for (const it of fresh) if (now.items[it.key]) now.items[it.key].lastAlertKey = alertKey(it);
        saveList(now);
      }
      const s = loadSettings();
      if ((s.ntfyError || null) !== error) { s.ntfyError = error; saveSettings(s); }
    }
    GM_setValue(ALERT_LOCK_KEY, 0);
  }

  // Other messages to your phone: a shop that can't be read, and the weekly overview.
  const UNREAD_MS = 2 * 24 * 3600 * 1000;
  // Shops of which at least half the products have not been read for 2 days, although the script tried recently.
  // (PLUS is only tried on plus.nl, so there the time alone counts.)
  function unreadShops() {
    const settings = loadSettings();
    if (!settings.autoCheck) return [];
    const age = (iso) => (iso ? Date.now() - new Date(iso).getTime() : Infinity);
    const items = Object.values(loadList().items);
    return [...BROWSER_STORES].map((store) => {
      const mine = items.filter((it) => it.store === store);
      const unread = mine.filter((it) => age(it.lastSeenAt || it.addedAt) > UNREAD_MS
        && (!ADAPTERS[store].fetchable || (it.lastError && age(it.lastCheckedAt) < (settings.autoCheckHours + 1) * 3600 * 1000)));
      return { store, unread, all: mine.length };
    }).filter((s) => s.unread.length && s.unread.length * 2 >= s.all);
  }

  function shopReport({ store, unread, all }) {
    const a = ADAPTERS[store];
    const last = unread.map((it) => it.lastSeenAt).filter(Boolean).sort().pop();
    const visit = !a.fetchable || unread.some(visitHelps);
    return {
      title: visit ? `Open ${a.host.replace('www.', '')} even in je browser` : `${a.label} kan niet worden gelezen`,
      body: `${unread.length} van je ${all} ${a.short}-producten ${last ? `zijn niet gelezen sinds ${showTime(last)}` : 'zijn nog nooit gelezen'}, dus je kunt deals missen.`
        + (visit ? ' Zodra je de site opent, worden ze weer gecheckt.' : ` Fout: ${unread[0].lastError}`),
      tags: 'warning',
    };
  }

  function weekReport() {
    const items = Object.values(loadList().items).sort((a, b) => a.store.localeCompare(b.store) || String(a.name).localeCompare(String(b.name)));
    const line = (it, promo, unit) => `• ${ADAPTERS[it.store]?.short || it.store}: ${it.name}${promo ? `, ${promo.label}` : ''} (${euro(unit)} per stuk${promo?.validity ? `, ${showDates(promo.validity)}` : ''})`;
    const deals = items.filter(isDeal), soon = items.filter((it) => it.upcoming), unread = unreadShops();
    const parts = [deals.length ? `Nu:\n${deals.map((it) => line(it, it.promo, itemPrice(it))).join('\n')}` : 'Geen deals die passen bij wat je zoekt.'];
    if (soon.length) parts.push(`Binnenkort:\n${soon.map((it) => line(it, it.upcoming, pricePerItem(it.upcoming.label, it.upcoming.price, it.price))).join('\n')}`);
    if (unread.length) parts.push(`Niet gelezen: ${unread.map((s) => ADAPTERS[s.store].short).join(', ')}`);
    return { title: `Weekoverzicht: ${deals.length} deal${deals.length === 1 ? '' : 's'}`, body: parts.join('\n\n'), tags: 'calendar' };
  }

  // Monday from 7:00, or on Tuesday or Wednesday if the browser was not open before that. Waits for the price check.
  function weekDue(settings) {
    const now = new Date(), day = (now.getDay() + 6) % 7; // 0 = Monday
    if (!settings.weekly || day > 2 || (day === 0 && now.getHours() < 7)) return null;
    const monday = today(new Date(now.getFullYear(), now.getMonth(), now.getDate() - day));
    if (settings.weeklySent === monday || !Object.keys(loadList().items).length) return null;
    return settings.autoCheck && (checking || dueKeys().length) ? null : monday;
  }

  async function sendReports() {
    const settings = loadSettings();
    if (sending || !settings.notify || !settings.ntfyTopic || Date.now() - GM_getValue(ALERT_LOCK_KEY, 0) < 60 * 1000) return;
    const jobs = unreadShops().filter(({ store }) => Date.now() - new Date(settings.shopAlerts?.[store] || 0).getTime() > UNREAD_MS)
      .map((shop) => ({ report: shopReport(shop), done: (s) => { s.shopAlerts = { ...s.shopAlerts, [shop.store]: nowIso() }; } }));
    const monday = weekDue(settings);
    if (monday) jobs.push({ report: weekReport(), done: (s) => { s.weeklySent = monday; } });
    if (!jobs.length) return;
    sending = true;
    GM_setValue(ALERT_LOCK_KEY, Date.now());
    try {
      for (const { report, done } of jobs) {
        const error = await postNtfy(settings.ntfyTopic, report);
        const s = loadSettings();
        s.ntfyError = error;
        if (!error) done(s);
        saveSettings(s);
        if (error) break; // tried again in a few minutes
      }
    } finally {
      sending = false;
      GM_setValue(ALERT_LOCK_KEY, 0);
    }
  }

  // Test run: report every product to ntfy, deal or not.
  function sendTestSummary() {
    const topic = loadSettings().ntfyTopic;
    const ah = Object.values(loadList().items).filter((it) => BROWSER_STORES.has(it.store));
    const sn = (it) => ADAPTERS[it.store]?.short || it.store;
    const fresh = (it) => it.lastCheckedAt && Date.now() - new Date(it.lastCheckedAt).getTime() < 10 * 60 * 1000;
    const okCount = ah.filter((it) => fresh(it) && !it.lastError).length;
    const lines = ah.map((it) => !fresh(it) ? `✗ ${sn(it)}: ${it.name}: niet gecheckt${it.store === 'plus' && STORE !== 'plus' ? ' (PLUS alleen op plus.nl)' : ''}`
      : it.lastError ? `✗ ${sn(it)}: ${it.name}: ${String(it.lastError).slice(0, 80)}`
      : `✓ ${sn(it)}: ${it.name} ${euro(it.price)}${it.promo ? ` (${it.promo.label})` : ''}${isDeal(it) ? ' → deal' : ''}`);
    if (!topic) { alert('Geen ntfy-topic ingesteld (menu: ntfy instellen).\n\n' + lines.join('\n')); return; }
    postNtfy(topic, {
      title: `Test deal-check: ${okCount} ok, ${ah.length - okCount} niet gelukt`,
      body: lines.join('\n') || 'geen producten op je watchlist', tags: 'test_tube', priority: '2',
    }).then((error) => { if (error) alert(`Melding versturen mislukt: ${error}`); });
  }

  // ---------- menu, sync, start ----------
  // Opens the latest version from GitHub (the query skips GitHub's 5-minute cache); Tampermonkey shows its update page.
  const SCRIPT_URL = 'https://raw.githubusercontent.com/bservet/deal-watchlist-userscript/main/supermarket-watchlist.user.js';
  {
    const list = loadList();
    if (applyPromoDates(list)) saveList(list);
  }
  // Runs every few minutes, because a tab can stay open for days.
  function tick() {
    const list = loadList();
    if (applyPromoDates(list)) { saveList(list); refreshButtons(); }
    notifyDeals().then(sendReports); // new deals, and pushes that failed earlier
    syncHistory().then(readExtras).then(readPoints).then(syncDeals);
    if (loadSettings().autoCheck && dueKeys().length) checkAll({ silent: true, all: false });
  }
  setInterval(tick, 5 * 60 * 1000);
  setTimeout(() => notifyDeals(), 3000);

  // One Tampermonkey menu item that opens a small menu with all actions (Tampermonkey has no submenus).
  const COMMANDS = [];
  const cmd = (name, fn) => COMMANDS.push([name, fn]);
  function openMenu() {
    document.getElementById('dw-menu')?.remove();
    const bg = document.createElement('div');
    bg.id = 'dw-menu';
    bg.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font:14px/1.4 system-ui,sans-serif;';
    const box = document.createElement('div');
    box.style.cssText = 'background:#fff;color:#222;border-radius:10px;padding:14px;min-width:300px;max-width:90vw;box-shadow:0 8px 30px rgba(0,0,0,.3);';
    const h = document.createElement('div');
    h.textContent = `Deal Watchlist v${typeof GM_info !== 'undefined' ? GM_info.script.version : '?'}`;
    h.style.cssText = 'font-weight:600;margin-bottom:8px;';
    box.appendChild(h);
    for (const [name, fn] of COMMANDS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = typeof name === 'function' ? name() : name;
      b.style.cssText = 'display:block;width:100%;text-align:left;margin:4px 0;padding:8px 10px;border:1px solid #ddd;border-radius:6px;background:#f7f7f7;color:#222;cursor:pointer;font:inherit;';
      b.addEventListener('click', () => { bg.remove(); fn(); });
      box.appendChild(b);
    }
    bg.appendChild(box);
    bg.addEventListener('click', (e) => { if (e.target === bg) bg.remove(); });
    document.addEventListener('keydown', function esc(e) { if (e.key === 'Escape') { bg.remove(); document.removeEventListener('keydown', esc); } });
    document.body.appendChild(bg);
  }
  GM_registerMenuCommand('Deal Watchlist…', openMenu);
  cmd('Test: alles nu checken + samenvatting naar telefoon', () => {
    if (!BACKGROUND) toast('Test gestart, je krijgt zo een melding op je telefoon');
    checkAll({ silent: true, ignoreLock: true }).then(sendTestSummary);
  });
  cmd('Script bijwerken', () => {
    window.open(`${SCRIPT_URL}?t=${Date.now()}`, '_blank');
  });
  // Available on every site.
  cmd('ntfy instellen (meldingen naar je telefoon)', () => {
    const s = loadSettings();
    const t = prompt('Je ntfy-topic (leeg = geen pushmeldingen vanuit de browser):', s.ntfyTopic || '');
    if (t == null) return;
    s.ntfyTopic = t.trim();
    s.ntfyError = null;
    saveSettings(s);
    refreshButtons();
    scheduleNotify();
    alert(s.ntfyTopic ? `ntfy ingesteld: ${s.ntfyTopic}` : 'ntfy uitgezet');
  });
  cmd('GitHub koppelen', connectGithub);
  if (BACKGROUND) {
    // Any other site: only the background check, nothing else.
    if (TEST_RUN) setTimeout(() => checkAll({ silent: true, ignoreLock: true }).then(sendTestSummary), 5000);
    else if (FORCE_CHECK) setTimeout(() => checkAll({ silent: true }), 5000);
    else setTimeout(tick, 15000 + Math.random() * 10000);
    return;
  }
  cmd('Open watchlist', togglePanel);
  cmd('Prijzen nu checken', () => checkAll());
  cmd(() => `Automatisch checken: ${loadSettings().autoCheck ? 'aan' : 'uit'} (klik om te wijzigen)`, () => {
    const s = loadSettings();
    s.autoCheck = !s.autoCheck;
    saveSettings(s);
    refreshButtons();
    toast(`Automatisch checken ${s.autoCheck ? 'aan' : 'uit'}`);
  });
  cmd('Watchlist nu naar GitHub sturen', () => (loadGh().token ? syncNow(true) : connectGithub()));
  cmd(() => `Meldingen: ${loadSettings().notify ? 'aan' : 'uit'} (klik om te wijzigen)`, () => {
    const s = loadSettings();
    s.notify = !s.notify;
    saveSettings(s);
    refreshButtons();
    toast(`Meldingen ${s.notify ? 'aan' : 'uit'}`);
  });

  cmd(() => `Weekoverzicht op maandag: ${loadSettings().weekly ? 'aan' : 'uit'} (klik om te wijzigen)`, () => {
    const s = loadSettings();
    s.weekly = !s.weekly;
    saveSettings(s);
    toast(`Weekoverzicht ${s.weekly ? 'aan' : 'uit'}`);
  });

  GM_addValueChangeListener(LIST_KEY, (_n, _o, _v, remote) => { if (remote) refreshButtons(); });

  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#dw-menu')) $('#dw-panel')?.remove(); });

  scan();
  updateFab();
  {
    const g = loadGh();
    const pullDue = g.token && (!g.lastPullAt || Date.now() - new Date(g.lastPullAt).getTime() > 10 * 60 * 1000);
    if (pullDue) setTimeout(() => syncNow(false, true), 1500); else scheduleSync();
  }

  setTimeout(tick, 8000);
})();
