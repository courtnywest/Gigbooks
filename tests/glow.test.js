// Glow up features: hero sparkline, brand deals on Home, monthly Wrapped, payment cheers.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { openApp, closeAll, go } = require("./helpers");

after(closeAll);

const inc = (id, date, source, type, amount) => ({ id, date, source, type, status:"received", amount });
const HISTORY = [
  inc("h1","2026-06-20","YouTube","Ad Revenue",700), inc("h2","2026-07-14","Affiliate","Affiliate",400),
  inc("h3","2026-08-12","YouTube","Ad Revenue",900), inc("h4","2026-09-12","Brewhaus","Brand Deal",1800),
  inc("h5","2026-10-10","Northpeak","Brand Deal",3000), inc("h6","2026-10-20","YouTube","Ad Revenue",980),
  inc("h7","2026-10-25","TikTok","Platform Payout",520)
];
const NOV_5 = new Date("2026-11-05T12:00:00");

test("hero shows a 6-month money-in sparkline with a readable label", async () => {
  const page = await openApp({ tables: { income: HISTORY } });
  const label = await page.getAttribute(".home-hero .hh-spark svg", "aria-label");
  assert.match(label, /^Money in, last 6 months: May \$0, Jun \$700, Jul \$400, Aug \$900, Sep \$1,800, Oct \$4,500$/);
  assert.deepEqual(page.errors, []);
});

test("no sparkline until there are two months with money in", async () => {
  const page = await openApp({ tables: { income: [inc("a","2026-10-10","Nike","Brand Deal",500)], expenses: [] } });
  assert.equal(await page.$(".hh-spark"), null);
});

test("the hero badge only celebrates months that are up", async () => {
  const up = await openApp({ tables: { income: HISTORY } }); // Oct 4,500 vs Sep 1,800
  assert.match(await up.textContent(".hh-chip"), /\+150% money in vs\. last month/);
  const down = await openApp({ tables: { income: HISTORY } }, undefined, { now: NOV_5 }); // partial Nov: nothing yet
  assert.equal(await down.$(".hh-chip"), null);
});

test("deals in progress show on Home, closest to paid first, paid deals left out", async () => {
  const page = await openApp({ tables: { pipeline_deals: [
    { id:"d1", brand_name:"Brewhaus", deliverable:"TikTok", estimated_value:900, stage:"pitched" },
    { id:"d2", brand_name:"Glowly", deliverable:"2 Reels", estimated_value:2500, stage:"signed" },
    { id:"d3", brand_name:"Old Deal", estimated_value:100, stage:"paid" },
    { id:"d4", brand_name:"Lumen", deliverable:"Unboxing", estimated_value:1200, stage:"delivered" }
  ] } });
  const names = await page.$$eval(".hd-card .hd-name", els => els.map(e => e.textContent));
  assert.deepEqual(names, ["Lumen", "Glowly", "Brewhaus"]);
  assert.match(await page.textContent(".hd-card:first-child"), /\$1,200.*Waiting for Payment/s);
  await page.click(".hd-card:first-child");
  await page.waitForSelector("#view-pipeline.active");
  assert.deepEqual(page.errors, []);
});

test("no deals, no deals section", async () => {
  const page = await openApp();
  assert.equal(await page.innerHTML("#homeDeals"), "");
});

test("a deal name can't inject markup", async () => {
  const page = await openApp({ tables: { pipeline_deals: [{ id:"x", brand_name:'<img src=x onerror="window.__pwn=1">', estimated_value:5, stage:"lead" }] } });
  assert.equal(await page.evaluate(() => window.__pwn), undefined);
  assert.equal(await page.$("#homeDeals img"), null);
});

test("early in the month, last month's Wrapped is offered and can be hidden", async () => {
  const page = await openApp({ tables: { income: HISTORY } }, undefined, { now: NOV_5 });
  assert.match(await page.textContent(".hw-card"), /Your October Wrapped is ready.*Best month yet/s);
  await page.click("[data-wrapped-dismiss]");
  assert.equal(await page.innerHTML("#homeWrapped"), "");
});

test("not offered later in the month", async () => {
  const page = await openApp({ tables: { income: HISTORY } }); // Oct 30
  assert.equal(await page.innerHTML("#homeWrapped"), "");
});

test("Wrapped shows the month, can hide amounts, and downloads a Story image", async () => {
  const page = await openApp({ tables: { income: HISTORY } }, undefined, { now: NOV_5 });
  await page.click("[data-month-wrapped]");
  const card = () => page.textContent(".wrapped.mw");
  assert.match(await card(), /October 2026 · Wrapped.*\$4,500.*earned from 3 payments.*Top payer\s*Northpeak.*Brand deals paid\s*1.*\+150%.*Biggest payment\s*\$3,000/s);
  await page.check("#mwHide");
  const hidden = await card();
  assert.doesNotMatch(hidden, /\$/);
  assert.match(hidden, /3 payments/);
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#mwShare")]);
  assert.equal(dl.suggestedFilename(), "gigbooks-2026-10-wrapped.png");
  const buf = require("fs").readFileSync(await dl.path());
  assert.equal(buf.readUInt32BE(16), 1080); // PNG width
  assert.equal(buf.readUInt32BE(20), 1920); // PNG height
  assert.deepEqual(page.errors, []);
});

test("marking an invoice paid gets a Giggy cheer", async () => {
  const page = await openApp({ tables: { invoices: [{ id:"inv1", invoice_number:12, client_name:"Aritzia", issue_date:"2026-10-01", due_date:"2026-11-01", status:"sent", line_items:[], subtotal:3500, total:3500 }] } });
  await go(page, "invoices");
  await page.click('[data-row-menu="inv-inv1"]');
  await page.click('[data-mark-paid="inv1"]');
  const cheer = await page.waitForSelector("#giggyCheer");
  assert.match(await cheer.textContent(), /Aritzia paid you \$3,500\./);
  assert.equal(await cheer.getAttribute("role"), "status");
  assert.deepEqual(page.errors, []);
});

test("plain mode: no cheer", async () => {
  const page = await openApp({ tables: {
    profiles: [{ id:"11111111-2222-3333-4444-555555555555", creator_settings:{ setupDone:true, vibe:"plain" } }],
    invoices: [{ id:"inv1", invoice_number:12, client_name:"Aritzia", issue_date:"2026-10-01", due_date:"2026-11-01", status:"sent", line_items:[], subtotal:3500, total:3500 }] } });
  await go(page, "invoices");
  await page.click('[data-row-menu="inv-inv1"]');
  await page.click('[data-mark-paid="inv1"]');
  await page.waitForSelector("#gbToast", { state:"visible" });
  assert.equal(await page.$("#giggyCheer"), null);
});
