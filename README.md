# Supermarket Deal Watchlist (Tampermonkey)

One userscript for **ah.nl, jumbo.com (jumbo.nl redirects there), dirk.nl, plus.nl and hema.nl**. It adds a ☆ button to every product tile and product page. Click it to put the product on a single shared watchlist. The script then tracks price, promotion and price history, and can alert you to deals.

File: `supermarket-watchlist.user.js` (the version is at the top of the file and at the bottom of the watchlist)

## Install (Firefox + Tampermonkey)

1. Install [Tampermonkey for Firefox](https://addons.mozilla.org/firefox/addon/tampermonkey/).
2. Open **[the install link](https://raw.githubusercontent.com/bservet/deal-watchlist-userscript/main/supermarket-watchlist.user.js)**. Tampermonkey shows an install page; click **Install** (or **Update** if you already have it).
3. In the Tampermonkey menu, use **GitHub koppelen** to load your watchlist, and **ntfy instellen** for push messages.
4. When the script first reads a shop's page, Tampermonkey asks whether it may connect to that domain. Choose **Always allow domain**.

It also works in Chrome or Edge with Tampermonkey (there, switch on **Allow user scripts** in Tampermonkey's extension details).

### Updates

Tampermonkey checks this repository for a newer version by itself (about once a day, or right away via Dashboard → *Check for userscript updates*). Your list and settings stay as they are. Opening the install link again also updates.

## Using it

- **☆ on a tile or product page** adds the product. It turns into a yellow ★, and the watchlist opens with the new product highlighted so you can set what to watch for right away. Click ★ again to remove the product.
  - AH: top-right of the tile. HEMA: top-right, next to HEMA's heart. Dirk: under Dirk's own list icon. Jumbo and PLUS: top-left of the tile. On product pages it is a button under the product title.
- **"Watchlist" button, bottom-right** opens the list on any of the five sites, split into *Deals*, *Binnenkort* (announced promotions) and *Overig*. Click ▸ next to a product for the rest:
  - the best earlier deal, the lowest price and when the price was read
  - **what to watch for** (dropdown): *elke aanbieding* (any promotion), *25% korting of meer*, *2+1 gratis of beter*, *1+1 gratis of beter*, or *alleen doelprijs* (target price only). The default for new products is 1+1; change it at the bottom of the panel
  - a **target price per item**. It works alongside the dropdown and counts the promotion: 1+1 gratis at €4 is €2 per item
  - **zelfde als**: link the same product at another shop. Linked products share one row, cheapest per item first. The script suggests likely matches; check that the pack sizes are the same
  - remove the product (**Ongedaan maken** puts it back, with its price history)
- **Prijzen checken** in the panel checks all prices now.
- **⚙** in the panel, or **Deal Watchlist…** in the Tampermonkey menu, has the rest: ntfy instellen, GitHub koppelen, sending the list to GitHub now, and switches for auto-check and notifications. Your list is backed up in GitHub after every change, and the price history once a day.

## Connect to GitHub (backup)

The userscript can keep a backup in your `deal-checker` repository: `watchlist.json` (products and choices) and `history.json` (price history, once a day). After a reinstall, connecting again brings both back.

1. Create a token at [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new):
   - **Token name:** deal-watchlist. **Expiration:** 1 year, or whatever you prefer.
   - **Repository access:** *Only select repositories* → `deal-checker`.
   - **Permissions → Repository permissions → Contents:** *Read and write*. Leave everything else at its default.
   - Click **Generate token** and copy it.
2. On any of the five shop sites, click the Tampermonkey icon, then **GitHub koppelen**. Confirm the repository (`bservet/deal-checker`) and paste the token.
3. The script first pulls the list from GitHub and adds any products you don't have here yet (for example after a fresh install, or products added on another computer). Products you removed here are not brought back. Then it sends the combined list. After that it is sent about 4 seconds after every add, removal or change of what you watch for. Prices are not in that file, so price updates while you browse do not trigger a commit; they go into `history.json` once a day. The panel footer shows the last sync, or the error if one failed.

The token is stored only in Tampermonkey on this computer, and it can do nothing except change files in that one repository. To disconnect, choose **GitHub koppelen** again and leave the token empty. You can also revoke the token on GitHub.

## How deals and alerts work in this version

- **Passive updates:** any watched product you come across while browsing gets its price updated.
- **Checking in your browser:** while one of the shop sites, tweakers.net or feedly.com is open, the script quietly re-reads each product about every 6 hours in the background. If you close the tab halfway, the next check continues with the products that were left (AH, Jumbo, Dirk and HEMA; PLUS only while you're on plus.nl). It sends normal requests from your own browser. A shop can refuse those: AH sometimes asks for a security check and Jumbo sometimes drops the connection. Then the products are read the next time you open that shop's site. New deals give a browser notification and, with your topic set via **ntfy instellen**, a push on your phone. On tweakers.net and feedly.com the script shows nothing; it only runs the check there. Price history (and "beste eerdere deal") covers the last year. Menu **Test: alles nu checken + samenvatting naar telefoon** checks everything right away and sends a summary push, deal or not.
- **Deal** = the price is at or below your target price, **or** there is a promotion that meets your choice in the dropdown. The script works out each promotion's real discount: 1+1 gratis = 50%, 2+1 gratis = 33%, 3e gratis = 33%, 2e halve prijs = 25%, "30% korting" = 30%, "2 voor €3,99" is compared with the normal price, and an old/new price gives its percentage. So "1+1 gratis of beter" also catches 2+2 gratis or 60% korting, but not 2+1. Promotions that don't match your choice are shown with a grey label.
- When a deal is new (a new promo or a new price), you get **one browser notification**. You are not alerted again for the same deal. If the push to your phone can't be delivered, the script tries again every few minutes.
- **Shop not read:** if at least half of a shop's products could not be read for 2 days, you get a push, for example to open ah.nl. At most once every 2 days per shop.
- **Weekly overview:** on Monday from 7:00 (or Tuesday or Wednesday, if the browser was closed) you get a push with the current and announced deals. Switch it off in the ⚙ menu.
- **Dates:** a promotion that has ended is no longer a deal, and an announced one ("binnenkort") becomes a deal on its start date, even if the shop can't be read that day.
- **PLUS caveat:** plus.nl builds its pages in the browser, so the server can't hand back the price. PLUS products are checked in a hidden frame, which only works while you are on plus.nl. They are skipped when the check runs from another shop's site.
- Promotion *groups* on the PLUS and AH offer pages (for example "1+1 gratis on all Crosta Mollica") aren't single products, so they get no ☆. Open a product inside the group and add that.

## Data

Everything is stored in Tampermonkey's own storage for this script and shared across all five sites. Nothing is sent anywhere except normal page requests to the shops and, once connected, the list of products, watch settings and price history to your own GitHub repository, and the alerts to ntfy. The GitHub copy has the full change history of your list.

```
{ version: 1, items: { "ah:wi238834": {
    store, productId, name, url, image, unit,
    price, originalPrice, promo: { label, validity } | null,
    targetPrice, lowestPrice,
    history: [ { at, price, originalPrice, promo } ],
    addedAt, lastSeenAt, lastCheckedAt, lastError } } }
```

## What was verified (12 Dec 2026) and what is a guess

Verified on the live sites: tile and product-page parsing for all five shops (HEMA on 12 Dec, both its older and newer page styles) (name, id, price, old price, promotion label, promo dates), button placement and clicking without opening the product, and the background read of product pages for AH, Jumbo and Dirk (plus the hidden-frame read for PLUS).

Not yet verified inside real Tampermonkey: the notification, the cross-site background requests (`GM_xmlhttpRequest`) and the menu. Supermarket sites change their HTML regularly. When a ☆ stops showing up or a price reads as "–", the selectors for that shop in `ADAPTERS` need an update.

HEMA shows one tile per colour or size group, and for products with variants the price is the lowest one. HEMA has no old/new prices on its pages, so HEMA deals are detected by their promotion label (1+1, 2+1, 3+1 gratis, % korting and so on).

Not covered: personal offers (AH Premium, Jumbo Extra's, Dirk app deals) and prices that differ per store. The script reads the public web price.

## Tests

`node test/run.mjs` runs the script in Chromium against small made-up shop pages (needs the `playwright` package). It contacts no real shop, GitHub or ntfy, so it can't tell whether a shop changed its pages.
