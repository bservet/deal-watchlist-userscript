// ==UserScript==
// @name         Supermarket Deal Watchlist (AH, Jumbo, Dirk, PLUS, HEMA)
// @namespace    deals.watchlist
// @version      0.10.0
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
 * Storage (Tampermonkey GM storage, shared across all four sites):
 *   "watchlist.v1" = { version: 1, items: { "<store>:<productId>": Item } }
 *   Item = {
 *     key, store, productId, name, url, image, unit,
 *     price, originalPrice, promo: { label, validity } | null,
 *     targetPrice,             // optional: alert when price <= this
 *     lowestPrice,             // lowest price ever observed
 *     history: [{ at, price, originalPrice, promo }],   // only appended on change
 *     addedAt, lastSeenAt, lastCheckedAt, lastError, lastAlertKey
 *   }
 *   "settings.v1" = { autoCheck, autoCheckHours, notify, lastAutoCheck }
 *   "github.v1"   = { repo, token, path, lastJson, lastSyncAt, lastError }  (optional sync of watchlist.json)
 *
 * Selectors were checked on the live sites on 12 Dec 2026. Supermarket sites
 * change often; every site-specific selector lives in ADAPTERS below.
 */
(function () {
  'use strict';

  const LIST_KEY = 'watchlist.v1';
  const SETTINGS_KEY = 'settings.v1';
  const LOCK_KEY = 'checkLock';
  const GH_KEY = 'github.v1';
  const GH_DEFAULT = { repo: 'bservet/deal-checker', path: 'watchlist.json', token: '', lastJson: null, lastSyncAt: null, lastError: null };
  const HISTORY_MAX = 200;
  const DEFAULT_SETTINGS = { autoCheck: true, autoCheckHours: 6, notify: true, lastAutoCheck: null, ntfyTopic: '' };
  // Shops that block automated checkers: these are checked here, in your own browser, and their deals pushed to ntfy.
  // All other shops are checked by the daily checker on your PC, which does its own ntfy pushes.
  // Shops the script checks itself, in the background, from any site (PLUS only while you're on plus.nl).
  const BROWSER_STORES = new Set(['ah', 'jumbo', 'dirk', 'hema', 'plus']);

  // ---------- small helpers ----------
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nowIso = () => new Date().toISOString();
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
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

  // <deal-rules> (copied verbatim into the cloud checker's deal-rules.js)
  // Estimated discount (0..1) of a promotion, from its label and prices. null = unknown.
  function promoDiscount(label, price, originalPrice) {
    const l = String(label || '').toLowerCase().replace(/\s+/g, ' ');
    let m;
    if ((m = l.match(/(\d+)\s*\+\s*(\d+)\s*gratis/))) return +m[2] / (+m[1] + +m[2]);           // 1+1 gratis = 0.5, 2+1 = 0.33
    if ((m = l.match(/(\d+)e\s*(?:artikel\s*)?gratis/))) return 1 / +m[1];                     // 3e gratis = 0.33
    if ((m = l.match(/(\d+)e\s*(?:artikel\s*)?halve\s*prijs/))) return 0.5 / +m[1];            // 2e halve prijs = 0.25
    if ((m = l.match(/(\d+)\s*%\s*korting/))) return +m[1] / 100;                               // 30% korting
    const regular = originalPrice ?? price;
    if ((m = l.match(/(\d+)\s*(?:stuks\s*)?voor\s*€?\s*(\d+)[.,](\d{2})/)) && regular) {        // 2 voor 3.99
      const total = +(m[2] + '.' + m[3]);
      // PLUS shows the bundle price itself as "price"; then originalPrice is the bundle's regular price.
      const regularTotal = originalPrice && price && Math.abs(price - total) < 0.005 ? originalPrice : +m[1] * regular;
      const d = 1 - total / regularTotal;
      if (d > 0 && d < 1) return d;
    }
    if (originalPrice && price && originalPrice > price) return 1 - price / originalPrice;      // was/now price
    return null;
  }

  // What a product is watched for. Default "any": every promotion counts.
  const WATCH_OPTIONS = {
    any: { label: 'elke aanbieding', min: 0 },
    '25': { label: '25% korting of meer', min: 0.245 },
    '2+1': { label: '2+1 gratis of beter', min: 0.33 },
    '1+1': { label: '1+1 gratis of beter', min: 0.495 },
    target: { label: 'alleen doelprijs', min: null },
  };

  // Is this product a deal for this person? item: { price, originalPrice, promo: {label}, targetPrice, watchFor }
  function dealReason(item) {
    if (item.targetPrice != null && item.price != null && item.price <= item.targetPrice) return 'doelprijs';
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
          price: parsePrice(offer.price) ?? parsePrice(textOf(priceBox)),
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
          price: (box && this.price(box)) ?? parsePrice(ld?.offers?.lowPrice ?? ld?.offers?.price),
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
          price: parsePrice(cur?.price) ?? (int ? parseFloat(`${int}.${dec || '00'}`) : null),
          originalPrice: parsePrice(strike?.price) ?? parsePrice(textOf($('.product-header-price-previous', doc))),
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
      isPromoText: (t) => /gratis|korting|halve prijs|\d\s*voor\s*€?\s*\d|%|\d\s*\+\s*\d/i.test(t) && t.length < 40,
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
          price: parsePrice(gtm.price) ?? srPrice ?? (int ? parseFloat(`${int.replace(/\D/g, '')}.${dec || '00'}`) : null),
          originalPrice: null,
          promoLabel: clean(gtm.promoLabel) || labels[0] || null,
          promoValidity: null,
        };
      },
      parseProductPage(doc, url) {
        const ld = jsonLdAny(doc, /Product/) || {};
        const offers = [].concat(ld.offers || [], ...(ld.hasVariant || []).map((v) => v.offers || []));
        const prices = offers.map((o) => parsePrice(o.price ?? o.lowPrice)).filter((v) => v != null);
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
          const today = new Date().toISOString().slice(0, 10);
          for (const pm of raw.matchAll(/"toIncludingVat":([0-9.]+),"validFrom":"([0-9-]{10})[^"]*","validTo":"([0-9-]{10})/g)) {
            if (pm[2] <= today && today <= pm[3]) { prices.push(parseFloat(pm[1])); break; }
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

  const upcomingStart = (it) => (String(it.upcoming?.validity || '').match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || null;
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  // An upcoming promotion whose start date has come: treat it as the current promotion until the next check.
  function activateStarted(list) {
    let changed = false;
    for (const it of Object.values(list.items)) {
      const start = upcomingStart(it);
      if (!it.upcoming || !start || start > today()) continue;
      const u = it.upcoming;
      if (u.price != null && it.price != null && u.price < it.price) it.originalPrice = it.price;
      if (u.price != null) it.price = u.price;
      it.promo = { label: u.label, validity: u.validity };
      it.upcoming = null;
      it.history = it.history || [];
      it.history.push({ at: nowIso(), price: it.price, originalPrice: it.originalPrice ?? null, promo: u.label });
      it.lowestPrice = it.lowestPrice == null ? it.price : Math.min(it.lowestPrice, it.price);
      changed = true;
    }
    return changed;
  }

  function recordObservation(item, p) {
    if (!p || p.price == null) return false;
    // A struck-through higher price without a label is still a discount.
    if (!p.promoLabel && p.originalPrice != null && p.originalPrice > p.price) p.promoLabel = 'Korting';
    const at = nowIso();
    for (const f of ['name', 'image', 'unit', 'url']) if (p[f]) item[f] = p[f];
    // A promotion that starts later (AH shows next week's Bonus): keep today's price, remember the promo as upcoming.
    let start = (String(p.promoValidity || '').match(/^(\d{4}-\d{2}-\d{2})/) || [])[1];
    // AH tiles show next week's Bonus too, without dates: recognise it from the product page seen earlier.
    if (!start && p.promoLabel && item.upcoming && p.promoLabel === item.upcoming.label) {
      start = upcomingStart(item);
      if (start > at.slice(0, 10)) p = Object.assign({}, p, { promoValidity: item.upcoming.validity });
    }
    if (p.promoLabel && start && start > at.slice(0, 10)) {
      item.upcoming = { label: p.promoLabel, validity: p.promoValidity, price: p.price };
      // Older versions stored this upcoming promo as if it were current: drop those entries.
      if (item.history) {
        item.history = item.history.filter((h) => !(h.promo === p.promoLabel && h.price === p.price));
        item.lowestPrice = item.history.length ? Math.min(...item.history.map((h) => h.price)) : null;
      }
      p = Object.assign({}, p, { price: p.originalPrice ?? p.price, originalPrice: null, promoLabel: null, promoValidity: null });
    } else item.upcoming = null;
    item.price = p.price;
    item.originalPrice = p.originalPrice ?? null;
    item.promo = p.promoLabel ? { label: p.promoLabel, validity: p.promoValidity || null } : null;
    item.lastSeenAt = at;
    item.lastError = null;
    item.history = item.history || [];
    const last = item.history[item.history.length - 1];
    const promo = item.promo ? item.promo.label : null;
    if (!last || last.price !== p.price || last.promo !== promo) {
      item.history.push({ at, price: p.price, originalPrice: item.originalPrice, promo });
      if (item.history.length > HISTORY_MAX) item.history.splice(0, item.history.length - HISTORY_MAX);
    }
    // Keep one year of price history (so "beste eerdere deal" and "laagste" cover the last year).
    const yearAgo = new Date(Date.now() - 365 * 86400000).toISOString();
    if (item.history.length && item.history[0].at < yearAgo) {
      item.history = item.history.filter((h) => h.at >= yearAgo);
      item.lowestPrice = Math.min(p.price, ...item.history.map((h) => h.price));
    }
    item.lowestPrice = item.lowestPrice == null ? p.price : Math.min(item.lowestPrice, p.price);
    return true;
  }

  function addProduct(p) {
    if (!p || !p.productId) return toast('Kon dit product niet lezen (selector verouderd?)', true);
    const list = loadList();
    const key = keyOf(p);
    const item = list.items[key] || {
      key, store: p.store, productId: p.productId, targetPrice: null, history: [], addedAt: nowIso(),
    };
    for (const f of ['name', 'image', 'unit', 'url']) if (p[f]) item[f] = p[f];
    recordObservation(item, p);
    list.items[key] = item;
    const g = loadGh();
    if (g.deleted && g.deleted[key]) { delete g.deleted[key]; saveGh(g); }
    saveList(list);
    toast(`Toegevoegd: ${item.name || key}`);
    scheduleNotify();
    setTimeout(() => openAndFocus(key), 0); // after the button refresh, which re-renders the panel
  }

  function removeKey(key) {
    const list = loadList();
    const name = list.items[key]?.name;
    delete list.items[key];
    const g = loadGh();
    g.deleted = Object.assign({}, g.deleted, { [key]: nowIso() }); // so a GitHub merge doesn't bring it back
    saveGh(g);
    saveList(list);
    toast(`Verwijderd: ${name || key}`);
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
      const d = promoDiscount(e.promo, e.price, e.originalPrice);
      // "1+1 gratis" doesn't change the shelf price; "voor 3.99" / "30% korting" already lowered it.
      const unit = d != null && /gratis|halve prijs/i.test(e.promo) ? e.price * (1 - d) : e.price;
      if (!best || unit < best.unit) best = { ...e, unit };
    });
    return best;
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
    #dw-fab { position: fixed; right: 18px; bottom: 18px; z-index: 2147483000; background: #1d1d1f; color: #fff;
      border-radius: 24px; padding: 10px 16px; font: 600 14px system-ui, sans-serif; cursor: pointer; box-shadow: 0 2px 10px rgba(0,0,0,.3); }
    #dw-fab b { background: #ffcc00; color: #000; border-radius: 10px; padding: 1px 7px; margin-left: 6px; }
    #dw-panel { position: fixed; right: 18px; bottom: 70px; z-index: 2147483001; width: min(560px, calc(100vw - 36px));
      max-height: 75vh; display: flex; flex-direction: column; background: #fff; color: #222; border-radius: 12px;
      box-shadow: 0 8px 30px rgba(0,0,0,.35); font: 13px/1.4 system-ui, sans-serif; overflow: hidden; }
    #dw-panel header { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; padding: 10px 12px; border-bottom: 1px solid #eee; }
    #dw-panel header h3 { margin: 0 auto 0 0; font-size: 15px; }
    #dw-panel button { font: inherit; border: 1px solid #ccc; background: #f6f6f6; border-radius: 6px; padding: 4px 8px; cursor: pointer; color: #222; }
    #dw-panel .dw-body { overflow: auto; padding: 4px 12px; }
    #dw-panel .dw-row { display: grid; grid-template-columns: 44px 1fr auto; gap: 8px; padding: 8px 0; border-bottom: 1px solid #f0f0f0; align-items: center; }
    #dw-panel .dw-row img { width: 44px; height: 44px; object-fit: contain; }
    #dw-panel .dw-row a { color: #222; text-decoration: none; font-weight: 600; }
    #dw-panel .dw-store { display: inline-block; font-size: 11px; font-weight: 700; padding: 0 6px; border-radius: 4px; color: #fff; margin-right: 4px; }
    #dw-panel .dw-promo { display: inline-block; background: #ff6600; color: #fff; border-radius: 4px; padding: 0 6px; font-size: 11px; margin-top: 2px; }
    #dw-panel .dw-deal { background: #fff8d6; }
    #dw-panel .dw-new { outline: 2px solid #ffcc00; outline-offset: -2px; border-radius: 6px; animation: dw-pulse 1.2s ease-out 2; }
    @keyframes dw-pulse { 0% { background: #fff3b0; } 100% { background: transparent; } }
    #dw-panel .dw-meta { color: #777; font-size: 11px; }
    #dw-panel .dw-price { text-align: right; white-space: nowrap; }
    #dw-panel .dw-price s { color: #999; margin-right: 4px; }
    #dw-panel .dw-price input { width: 58px; font: inherit; padding: 1px 3px; margin-top: 3px; }
    #dw-panel .dw-watch { font: inherit; font-size: 11px; margin-top: 3px; max-width: 150px; }
    #dw-panel footer { padding: 6px 12px; border-top: 1px solid #eee; color: #777; font-size: 11px; }
    #dw-toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); z-index: 2147483002; background: #1d1d1f;
      color: #fff; padding: 8px 14px; border-radius: 8px; font: 13px system-ui, sans-serif; opacity: 0; transition: opacity .2s; pointer-events: none; }
    #dw-toast.dw-show { opacity: 1; } #dw-toast.dw-err { background: #b00020; }
  `);

  let toastTimer;
  function toast(msg, err) {
    if (BACKGROUND) { if (err) console.warn('[deal-watchlist]', msg); return; }
    let t = $('#dw-toast');
    if (!t) { t = document.createElement('div'); t.id = 'dw-toast'; document.body.appendChild(t); }
    t.textContent = msg;
    t.classList.toggle('dw-err', !!err);
    t.classList.add('dw-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('dw-show'), 2500);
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
      const p = getProduct();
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
    if (recordObservation(list.items[key], p)) { saveList(list); scheduleNotify(); }
  }

  function scan() {
    // product tiles
    for (const card of $$(SITE.cardSelector)) {
      if ($(':scope > .dw-btn', card)) continue;
      let p;
      try { p = SITE.parseCard(card); } catch (e) { continue; }
      if (!p || !p.productId) continue;
      card.classList.add('dw-host');
      const b = makeButton(() => { try { return SITE.parseCard(card); } catch (e) { return null; } }, false);
      b.dataset.key = keyOf(p);
      if (SITE.btnPos) b.style.cssText = SITE.btnPos;
      card.appendChild(b);
      paintButton(b);
      observePassively(p);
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
      fab = document.createElement('div');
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
    renderPanel();
    const row = $$('#dw-panel .dw-row').find((r) => r.dataset.row === key);
    if (!row) return;
    row.classList.add('dw-new');
    row.scrollIntoView({ block: 'nearest' });
    const sel = $('select[data-watch]', row);
    if (sel) sel.focus();
  }

  function renderPanel() {
    let panel = $('#dw-panel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'dw-panel';
      document.body.appendChild(panel);
      panel.addEventListener('click', onPanelClick);
      panel.addEventListener('change', onPanelChange);
    }
    const settings = loadSettings();
    const items = Object.values(loadList().items).sort((a, b) =>
      (isDeal(b) - isDeal(a)) || a.store.localeCompare(b.store) || String(a.name).localeCompare(String(b.name)));
    const rows = items.map((it) => {
      const s = ADAPTERS[it.store] || { short: it.store, color: '#888' };
      return `<div class="dw-row ${isDeal(it) ? 'dw-deal' : ''}" data-row="${esc(it.key)}">
        <img src="${/^https:\/\//.test(it.image || '') ? esc(it.image) : ''}" alt="" referrerpolicy="no-referrer">
        <div>
          <span class="dw-store" style="background:${s.color};${it.store === 'jumbo' ? 'color:#000' : ''}">${esc(s.short)}</span>
          <a href="${/^https:\/\//.test(it.url || '') ? esc(it.url) : '#'}" target="_blank" rel="noopener">${esc(it.name || it.key)}</a>
          ${it.unit ? `<span class="dw-meta"> · ${esc(it.unit)}</span>` : ''}
          ${it.promo ? `<div><span class="dw-promo" ${isDeal(it) ? '' : 'style="background:#999" title="Aanbieding, maar niet wat je zoekt"'}>${esc(it.promo.label)}</span> <span class="dw-meta">${esc(it.promo.validity || '')}</span></div>` : ''}
          ${it.upcoming ? `<div><span class="dw-promo" style="background:#fff;color:#555;border:1px dashed #999" title="Deze aanbieding is nog niet begonnen. Je krijgt een melding als hij ingaat en past bij je keuze.">binnenkort: ${esc(it.upcoming.label)}${it.upcoming.price != null && it.upcoming.price !== it.price && !String(it.upcoming.label).includes(it.upcoming.price.toFixed(2)) && !String(it.upcoming.label).includes(it.upcoming.price.toFixed(2).replace('.', ',')) ? ` (wordt ${euro(it.upcoming.price)})` : ''}</span> <span class="dw-meta">${esc(it.upcoming.validity || '')}</span></div>` : ''}
          <div class="dw-meta">${(() => { const b = bestPastDeal(it); return b ? `beste eerdere deal: ${esc(b.promo)}, ${euro(b.price)}${Math.abs(b.unit - b.price) > 0.005 ? ` (≈ ${euro(b.unit)} per stuk)` : ''} op ${new Date(b.at).toLocaleDateString('nl-NL')}` : 'beste eerdere deal: nog niet bekend'; })()}</div>
          <div class="dw-meta">laagste ${euro(it.lowestPrice)} · prijs van ${it.lastSeenAt ? new Date(it.lastSeenAt).toLocaleString('nl-NL') : '–'}${it.lastError && (!it.lastSeenAt || it.lastCheckedAt > it.lastSeenAt) ? ` · <span style="color:#b00020">check ${it.lastCheckedAt ? new Date(it.lastCheckedAt).toLocaleString('nl-NL', { hour: '2-digit', minute: '2-digit' }) : ''} mislukt: ${esc(it.lastError)}</span>` : ''}</div>
        </div>
        <div class="dw-price">
          ${it.originalPrice && it.originalPrice !== it.price ? `<s>${euro(it.originalPrice)}</s>` : ''}<b>${euro(it.price)}</b><br>
          <select class="dw-watch" data-watch="${esc(it.key)}" title="Waarvoor wil je een melding?">${Object.entries(WATCH_OPTIONS).map(([k, o]) => `<option value="${k}" ${(it.watchFor || 'any') === k ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select><br>
          <label class="dw-meta" title="Melding als de prijs op of onder dit bedrag komt (werkt naast de keuze hierboven)">doel <input type="number" step="0.01" min="0" data-target="${esc(it.key)}" value="${it.targetPrice ?? ''}"></label>
          <button data-remove="${esc(it.key)}" title="Verwijder">✕</button>
        </div>
      </div>`;
    }).join('');
    panel.innerHTML = `
      <header>
        <h3>Watchlist (${items.length})</h3>
        <button data-act="check">Prijzen checken</button>
        <button data-act="close">✕</button>
      </header>
      <div class="dw-body">${rows || '<p>Nog niets. Klik op ☆ bij een product om het te volgen.</p>'}</div>
      <footer>Automatisch checken (in je browser): ${settings.autoCheck ? `aan, elke ${settings.autoCheckHours} uur` : 'uit'} · laatste check ${settings.lastAutoCheck ? new Date(settings.lastAutoCheck).toLocaleString('nl-NL') : 'nog niet'}<br>${ghStatus()} · script v${esc(typeof GM_info !== 'undefined' ? GM_info.script.version : '?')}</footer>`;
  }

  function onPanelClick(e) {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.dataset.remove) { removeKey(t.dataset.remove); refreshButtons(); return; }
    ({ check: () => checkAll(false), json: exportJson, csv: exportCsv, import: importJson, close: togglePanel }[t.dataset.act] || (() => {}))();
  }

  function onPanelChange(e) {
    const wkey = e.target.dataset.watch;
    if (wkey) {
      const list = loadList();
      if (!list.items[wkey]) return;
      list.items[wkey].watchFor = e.target.value;
      list.items[wkey].lastAlertKey = null;
      saveList(list);
      toast(`Melding bij: ${WATCH_OPTIONS[e.target.value].label}`);
      scheduleNotify();
      updateFab();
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
    updateFab();
  }


  // ---------- GitHub sync (watchlist.json for the daily cloud checker) ----------
  // Only the fields the checker needs are synced, so price updates while browsing don't cause commits.
  const loadGh = () => Object.assign({}, GH_DEFAULT, GM_getValue(GH_KEY, {}));
  const saveGh = (g) => GM_setValue(GH_KEY, g);

  function compactJson() {
    const items = {};
    for (const it of Object.values(loadList().items).sort((a, b) => a.key.localeCompare(b.key))) {
      items[it.key] = { key: it.key, store: it.store, productId: it.productId, name: it.name || null, url: it.url, targetPrice: it.targetPrice ?? null, watchFor: it.watchFor || 'any' };
    }
    return JSON.stringify({ version: 1, items }, null, 2) + '\n';
  }

  function ghStatus() {
    const g = loadGh();
    if (!g.token) return 'GitHub-sync: niet gekoppeld (Tampermonkey-menu → GitHub koppelen)';
    if (g.lastError) return `GitHub-sync: <span style="color:#b00020">${esc(g.lastError)}</span>`;
    return `GitHub-sync: ${esc(g.repo)} · laatst ${g.lastSyncAt ? new Date(g.lastSyncAt).toLocaleString('nl-NL') : 'nog niet'}`;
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
    syncTimer = setTimeout(() => syncNow(false), 4000);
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
        targetPrice: it.targetPrice ?? null, watchFor: it.watchFor || 'any', history: [], addedAt: nowIso(),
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

  function connectGithub() {
    const g = loadGh();
    const repo = prompt('GitHub-repository (eigenaar/naam):', g.repo);
    if (repo == null) return;
    const token = prompt('Plak je fine-grained GitHub-token (alleen "Contents: Read and write" op deze repository).\nLaat leeg om de koppeling te verwijderen.', '');
    if (token == null) return;
    saveGh(Object.assign(g, { repo: repo.trim() || GH_DEFAULT.repo, token: token.trim(), lastJson: null, lastError: null }));
    if (token.trim()) { toast('GitHub gekoppeld, watchlist wordt gestuurd…'); syncNow(true); } else toast('GitHub-koppeling verwijderd');
  }

  // ---------- export / import ----------
  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  const stamp = () => new Date().toISOString().slice(0, 10);
  function exportJson() {
    download(`watchlist-${stamp()}.json`, JSON.stringify(loadList(), null, 2), 'application/json');
  }
  function exportCsv() {
    const cols = ['store', 'name', 'unit', 'price', 'originalPrice', 'promo', 'promoValidity', 'targetPrice', 'lowestPrice', 'url', 'addedAt', 'lastSeenAt'];
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = Object.values(loadList().items).map((it) => cols.map((c) =>
      q(c === 'promo' ? it.promo?.label : c === 'promoValidity' ? it.promo?.validity : it[c])).join(';'));
    download(`watchlist-${stamp()}.csv`, '﻿' + [cols.join(';'), ...lines].join('\r\n'), 'text/csv');
  }
  function importJson() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'application/json,.json';
    inp.onchange = async () => {
      try {
        const data = JSON.parse(await inp.files[0].text());
        const incoming = data.items || {};
        const list = loadList();
        let added = 0;
        for (const [k, it] of Object.entries(incoming)) {
          if (!it || !it.store || !it.productId) continue;
          if (!list.items[k]) { list.items[k] = it; added++; } else if (list.items[k].targetPrice == null && it.targetPrice != null) list.items[k].targetPrice = it.targetPrice;
        }
        saveList(list);
        toast(`${added} producten geïmporteerd`);
        refreshButtons();
      } catch (e) { toast('Import mislukt: geen geldig JSON-bestand', true); }
    };
    inp.click();
  }

  // ---------- price checks + alerts ----------
  function gmGet(url) {
    return new Promise((resolve, reject) => GM_xmlhttpRequest({
      method: 'GET', url, timeout: 20000,
      onload: (r) => (r.status >= 200 && r.status < 300 ? resolve(r.responseText) : reject(new Error('HTTP ' + r.status))),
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

  const AH_VISIT_NEEDED = 'AH vroeg om een beveiligingscheck; wordt gecheckt zodra je ah.nl opent';
  async function fetchProduct(it) {
    const a = ADAPTERS[it.store];
    if (a.fetchable) {
      // On the shop's own site, read the page like the site itself does (with your normal session there).
      const html = it.store === STORE
        ? await fetch(it.url, { credentials: 'include' }).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
        : await gmGet(it.url);
      const doc = new DOMParser().parseFromString(html, 'text/html');
      if (it.store === 'ah' && html.length < 20000 && !doc.title) throw new Error(AH_VISIT_NEEDED);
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

  let checking = false;
  async function checkAll(silent, ignoreLock, onlyStore) {
    if (checking) return;
    const lock = GM_getValue(LOCK_KEY, 0);
    if (!ignoreLock && Date.now() - lock < 10 * 60 * 1000) { if (!silent) toast('Er loopt al een check in een ander tabblad'); return; }
    checking = true;
    GM_setValue(LOCK_KEY, Date.now());
    const keys = Object.keys(loadList().items).filter((k) => (!silent || BROWSER_STORES.has(loadList().items[k].store)) && (!onlyStore || loadList().items[k].store === onlyStore));
    let ok = 0, fail = 0, skipped = 0;
    const failedKeys = [];
    // Spread requests per shop like a person clicking through (AH refuses quick series of page loads).
    const pause = (store) => sleep(store === 'ah' ? 6000 + Math.random() * 4000 : 1500 + Math.random() * 1000);
    try {
      for (const [i, key] of keys.entries()) {
        if (!silent) toast(`Checken ${i + 1}/${keys.length}…`);
        const it = loadList().items[key];
        if (!it) continue;
        let p, err = null;
        try {
          p = await fetchProduct(it);
          if (p === undefined) { skipped++; continue; }
          if (!p || p.price == null) err = 'prijs niet gevonden';
        } catch (e) { err = e.message || String(e); }
        const list = loadList();
        const cur = list.items[key];
        if (!cur) continue;
        cur.lastCheckedAt = nowIso();
        if (err) { cur.lastError = err; fail++; failedKeys.push(key); } else { recordObservation(cur, p); ok++; }
        saveList(list);
        GM_setValue(LOCK_KEY, Date.now());
        await pause(it.store);
      }
      // Try failed products once more after a minute.
      if (failedKeys.some((k) => loadList().items[k]?.lastError !== AH_VISIT_NEEDED)) {
        await sleep(60000);
        for (const key of failedKeys) {
          const it = loadList().items[key];
          if (!it) continue;
          let p = null;
          if (it.lastError === AH_VISIT_NEEDED) continue;
          try { p = await fetchProduct(it); } catch (e) { /* keep first error */ }
          GM_setValue(LOCK_KEY, Date.now());
          if (p && p.price != null) {
            const list = loadList();
            const cur = list.items[key];
            if (cur) { recordObservation(cur, p); cur.lastCheckedAt = nowIso(); saveList(list); fail--; ok++; }
          }
          await pause(it.store);
        }
      }
    } finally {
      GM_setValue(LOCK_KEY, 0);
      checking = false;
    }
    const s = loadSettings();
    s.lastAutoCheck = nowIso();
    saveSettings(s);
    notifyDeals();
    refreshButtons();
    if (!silent) toast(`Klaar: ${ok} bijgewerkt${fail ? `, ${fail} mislukt` : ''}${skipped ? `, ${skipped} PLUS-producten worden gecheckt als je op plus.nl bent` : ''}`, fail > 0);
  }

  function notifyDeals() {
    const settings = loadSettings();
    const list = loadList();
    const fresh = [];
    for (const it of Object.values(list.items)) {
      if (!isDeal(it)) { it.lastAlertKey = null; continue; }
      const k = `${it.promo?.label || ''}|${it.price}`;
      if (it.lastAlertKey !== k) { fresh.push(it); it.lastAlertKey = k; }
    }
    saveList(list);
    if (!fresh.length || !settings.notify) return;
    const line = (it) => `${ADAPTERS[it.store]?.short || it.store}: ${it.name} ${euro(it.price)}${it.promo ? ` (${it.promo.label})` : ''}`;
    GM_notification({
      title: fresh.length === 1 ? 'Deal op je watchlist' : `${fresh.length} deals op je watchlist`,
      text: fresh.slice(0, 5).map(line).join('\n') + (fresh.length > 5 ? `\n+${fresh.length - 5} meer` : ''),
      timeout: 15000,
      onclick: () => { window.focus(); if (BACKGROUND) window.open(fresh.length === 1 ? fresh[0].url : 'https://www.ah.nl/', '_blank'); else if (!$('#dw-panel')) renderPanel(); },
    });
    if (settings.ntfyTopic) {
      GM_xmlhttpRequest({
        method: 'POST',
        url: `https://ntfy.sh/${encodeURIComponent(settings.ntfyTopic)}?title=${encodeURIComponent(fresh.length === 1 ? `Deal: ${fresh[0].name}` : `${fresh.length} nieuwe deals`)}`,
        headers: { Tags: 'shopping_cart', ...(fresh.length === 1 ? { Click: fresh[0].url } : {}) },
        data: fresh.map(line).join('\n'),
        onerror: () => toast('ntfy-melding versturen mislukt', true),
      });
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
    GM_xmlhttpRequest({
      method: 'POST',
      url: `https://ntfy.sh/${encodeURIComponent(topic)}?title=${encodeURIComponent(`Test deal-check: ${okCount} ok, ${ah.length - okCount} niet gelukt`)}`,
      headers: { Tags: 'test_tube', Priority: '2' },
      data: lines.join('\n') || 'geen producten op je watchlist',
    });
  }

  // ---------- menu, sync, start ----------
  // Opens the latest version from GitHub (the query skips GitHub's 5-minute cache); Tampermonkey shows its update page.
  const SCRIPT_URL = 'https://raw.githubusercontent.com/bservet/deal-watchlist-userscript/main/supermarket-watchlist.user.js';
  {
    const list = loadList();
    if (activateStarted(list)) { saveList(list); setTimeout(() => { notifyDeals(); refreshButtons(); }, 3000); }
  }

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
      b.textContent = name;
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
    checkAll(true, true).then(sendTestSummary);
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
    saveSettings(s);
    alert(s.ntfyTopic ? `ntfy ingesteld: ${s.ntfyTopic}` : 'ntfy uitgezet');
  });
  cmd('GitHub koppelen', connectGithub);
  if (BACKGROUND) {
    // Any other site: only the background check, nothing else.
    const s = loadSettings();
    const due = !s.lastAutoCheck || Date.now() - new Date(s.lastAutoCheck).getTime() > s.autoCheckHours * 3600 * 1000;
    const hasAh = Object.values(loadList().items).some((it) => BROWSER_STORES.has(it.store));
    if (TEST_RUN) setTimeout(() => checkAll(true, true).then(sendTestSummary), 5000);
    else if (s.autoCheck && (due || FORCE_CHECK) && hasAh) setTimeout(() => checkAll(true), FORCE_CHECK ? 5000 : 15000 + Math.random() * 10000);
    return;
  }
  cmd('Open watchlist', togglePanel);
  cmd('Prijzen nu checken', () => checkAll(false));
  cmd('Automatisch checken aan/uit', () => {
    const s = loadSettings();
    s.autoCheck = !s.autoCheck;
    saveSettings(s);
    toast(`Automatisch checken ${s.autoCheck ? 'aan' : 'uit'}`);
  });
  cmd('Watchlist nu naar GitHub sturen', () => (loadGh().token ? syncNow(true) : connectGithub()));
  cmd('Meldingen aan/uit', () => {
    const s = loadSettings();
    s.notify = !s.notify;
    saveSettings(s);
    toast(`Meldingen ${s.notify ? 'aan' : 'uit'}`);
  });

  GM_addValueChangeListener(LIST_KEY, (_n, _o, _v, remote) => { if (remote) refreshButtons(); });

  scan();
  updateFab();
  {
    const g = loadGh();
    const pullDue = g.token && (!g.lastPullAt || Date.now() - new Date(g.lastPullAt).getTime() > 10 * 60 * 1000);
    if (pullDue) setTimeout(() => syncNow(false, true), 1500); else scheduleSync();
  }

  const s = loadSettings();
  const due = !s.lastAutoCheck || Date.now() - new Date(s.lastAutoCheck).getTime() > s.autoCheckHours * 3600 * 1000;
  const stale = (it) => !it.lastSeenAt || Date.now() - new Date(it.lastSeenAt).getTime() > s.autoCheckHours * 3600 * 1000;
  const ahStale = STORE === 'ah' && Object.values(loadList().items).some((it) => it.store === 'ah' && (stale(it) || it.lastError));
  if (s.autoCheck && (due || ahStale) && Object.keys(loadList().items).length) setTimeout(() => checkAll(true, false, ahStale && !due ? 'ah' : null), 8000);
})();
