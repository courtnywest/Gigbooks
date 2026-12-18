// Consent to the Terms and Privacy Policy, and 2FA before connecting a bank.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { openApp, closeAll, go } = require("./helpers");

after(closeAll);

const NO_TERMS = { id:"11111111-2222-3333-4444-555555555555", email:"creator@example.com", user_metadata:{ full_name:"Test Creator" } };

test("an account with no recorded consent must agree before using the app, and it's saved with a version", async () => {
  const page = await openApp({ user: NO_TERMS });
  await page.waitForSelector("#termsGate", { state:"visible" });
  assert.equal(await page.isDisabled("#termsGateAgree"), true); // can't agree without ticking
  await page.check("#termsGateBox");
  await page.click("#termsGateAgree");
  await page.waitForSelector("#termsGate", { state:"detached" });
  const saved = await page.evaluate(() => window.__updateUser[0].data);
  assert.equal(saved.terms_version, "2026-11");
  assert.match(saved.terms_accepted_at, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(page.errors, []);
});

test("an account that already agreed to this version isn't asked again", async () => {
  const page = await openApp({});
  assert.equal(await page.$("#termsGate"), null);
});

test("sign-up won't go through without the terms box, and records consent when ticked", async () => {
  const page = await openApp({ loggedOut:true });
  await page.evaluate(() => { document.querySelectorAll(".authpage").forEach(p => p.classList.remove("active")); document.getElementById("page-signup").classList.add("active"); });
  await page.fill('#signupForm [name="name"]', "New Creator");
  await page.fill('#signupForm [name="email"]', "new@example.com");
  await page.fill("#signupPassword", "Password123");
  await page.selectOption('#signupForm [name="role"]', "Content Creator");
  await page.click('#signupForm button[type="submit"]');
  assert.match(await page.textContent("#signupError"), /agree to the Terms/);
  assert.equal(await page.evaluate(() => window.__signUp), undefined);
  await page.check("#signupTerms");
  await page.click('#signupForm button[type="submit"]');
  await page.waitForFunction(() => window.__signUp);
  const meta = await page.evaluate(() => window.__signUp.options.data);
  assert.equal(meta.terms_version, "2026-11");
  assert.ok(meta.terms_accepted_at);
});

test("connecting a bank without 2FA asks you to set it up and never asks the server for a Plaid token", async () => {
  const page = await openApp({ missingTables: [], tables: { billing:[{ user_id:"11111111-2222-3333-4444-555555555555", plan:"pro" }], bank_connection_status:[], bank_transactions:[] } });
  await go(page, "bank");
  await page.click("#bankConnectFromPageBtn");
  await page.waitForSelector("#bankMfaSetupBtn");
  assert.match(await page.textContent("#settingsModalBox"), /two-factor authentication first/i);
  const invokes = await page.evaluate(() => (window.__invokes || []).map(c => c.name));
  assert.ok(!invokes.includes("plaid-link-token"));
});

test("with 2FA verified this session, connecting a bank goes ahead", async () => {
  const page = await openApp({ aal: { currentLevel:"aal2", nextLevel:"aal2" }, missingTables: [], tables: { billing:[{ user_id:"11111111-2222-3333-4444-555555555555", plan:"pro" }], bank_connection_status:[], bank_transactions:[] }, functions: { "plaid-link-token": { linkToken:"link-x" } } },
    undefined, { init: () => { window.Plaid = { create: () => ({ open(){} }) }; } });
  await go(page, "bank");
  await page.click("#bankConnectFromPageBtn");
  await page.waitForFunction(() => (window.__invokes || []).some(c => c.name === "plaid-link-token"));
  assert.equal(await page.$("#bankMfaSetupBtn"), null);
});
