// Bank sync through Plaid: syncing, reconnect warnings and disconnecting.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { openApp, closeAll, go } = require("./helpers");

after(closeAll);

const OWNER = "11111111-2222-3333-4444-555555555555";
const CONN = { id:"bc1", user_id:OWNER, institution_name:"Chase", status:"active", last_synced_at:"2026-10-29T10:00:00Z" };
const invokes = page => page.evaluate(() => window.__invokes || []);
const toast = page => page.waitForSelector("#gbToast", { state:"visible" }).then(el => el.textContent());

test("Sync now syncs the books you're looking at and reports what came in", async () => {
  const page = await openApp({
    tables: { bank_connection_status:[CONN], bank_transactions:[] },
    functions: { "plaid-sync-transactions": { results:[{ connectionId:"bc1", added:3, modified:0, removed:0 }] } }
  });
  await go(page, "bank");
  await page.click("#bankSyncNowBtn");
  assert.match(await toast(page), /Synced 3 transactions/);
  const call = (await invokes(page)).find(c => c.name === "plaid-sync-transactions");
  assert.deepEqual(call.body, { ownerId: OWNER });
  assert.deepEqual(page.errors, []);
});

test("a bank whose login expired is called out instead of 'up to date'", async () => {
  const page = await openApp({
    tables: { bank_connection_status:[CONN], bank_transactions:[] },
    functions: { "plaid-sync-transactions": { results:[{ connectionId:"bc1", added:0, modified:0, removed:0, error:"ITEM_LOGIN_REQUIRED" }] } }
  });
  await go(page, "bank");
  await page.click("#bankSyncNowBtn");
  assert.match(await toast(page), /One bank needs reconnecting/);
});

test("disconnecting goes through Plaid and clears that bank's unreviewed transactions", async () => {
  const page = await openApp({
    tables: {
      bank_connection_status:[CONN],
      bank_transactions:[
        { id:"bt1", bank_connection_id:"bc1", date:"2026-10-20", amount:42, merchant_name:"ADOBE", status:"unclassified" },
        { id:"bt2", bank_connection_id:"bc1", date:"2026-10-21", amount:-500, merchant_name:"NIKE", status:"dismissed" }
      ]
    },
    functions: { "plaid-disconnect": { ok:true } }
  });
  await go(page, "settings");
  await page.click("[data-settings-tab='connections']");
  await page.click("[data-setting=connectedAccounts]");
  await page.click("[data-disconnect-bank=bc1]");
  await page.waitForSelector("#connectedAccountsList:has-text('No accounts connected yet')");
  const call = (await invokes(page)).find(c => c.name === "plaid-disconnect");
  assert.deepEqual(call.body, { connectionId:"bc1" });
  const left = await page.evaluate(() => JSON.stringify(window.__invokes.map(c => c.name)));
  assert.doesNotMatch(left, /disconnect_bank/);
  assert.deepEqual(page.errors, []);
});

test("a failed disconnect leaves the bank listed", async () => {
  const page = await openApp({ tables: { bank_connection_status:[CONN], bank_transactions:[] } }); // no function deployed
  await go(page, "settings");
  await page.click("[data-settings-tab='connections']");
  await page.click("[data-setting=connectedAccounts]");
  await page.click("[data-disconnect-bank=bc1]");
  assert.match(await toast(page), /Couldn't disconnect that account/);
  assert.ok(await page.$("[data-disconnect-bank=bc1]"));
});

// A fake Plaid Link that records how it was opened.
const FAKE_PLAID = `window.Plaid = { create(cfg){ (window.__plaid = window.__plaid || []).push({ token: cfg.token, received: cfg.receivedRedirectUri || null }); return { open(){} }; } };`;

test("Connect Bank keeps the link token so a bank's own login page can hand back", async () => {
  const page = await openApp({ tables: { bank_connection_status:[], bank_transactions:[] },
    functions: { "plaid-link-token": { linkToken:"link-sandbox-abc" } } }, undefined, { init: FAKE_PLAID });
  await go(page, "bank");
  await page.click("#bankConnectFromPageBtn");
  await page.waitForFunction(() => window.__plaid && window.__plaid.length === 1);
  assert.deepEqual(await page.evaluate(() => window.__plaid[0]), { token:"link-sandbox-abc", received:null });
  assert.equal(await page.evaluate(() => sessionStorage.getItem("gigbooks_plaid_link_token")), "link-sandbox-abc");
});

test("coming back from the bank's login page reopens Plaid to finish connecting", async () => {
  const page = await openApp({ tables: { bank_connection_status:[], bank_transactions:[] } }, undefined, {
    init: FAKE_PLAID + `sessionStorage.setItem("gigbooks_plaid_link_token", "link-sandbox-abc");`,
    query: "?oauth_state_id=st-123" });
  await page.waitForFunction(() => window.__plaid && window.__plaid.length === 1);
  const call = await page.evaluate(() => window.__plaid[0]);
  assert.equal(call.token, "link-sandbox-abc");
  assert.match(call.received, /\?oauth_state_id=st-123$/);
  assert.doesNotMatch(await page.evaluate(() => location.search), /oauth_state_id/);
  assert.deepEqual(page.errors, []);
});

test("coming back without a saved session says to try again", async () => {
  const page = await openApp({ tables: { bank_connection_status:[], bank_transactions:[] } }, undefined, { init: FAKE_PLAID, query: "?oauth_state_id=st-123" });
  assert.match(await toast(page), /timed out\. Please try connecting again/);
  assert.equal(await page.evaluate(() => (window.__plaid || []).length), 0);
});
