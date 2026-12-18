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

test("coming back from a bank's own login page reopens Plaid Link with the saved token", async () => {
  const page = await openApp(
    { missingTables: [], tables: { bank_connection_status:[], bank_transactions:[], billing:[] } },
    undefined,
    { query: "?oauth_state_id=abc123", init: () => {
      localStorage.setItem("gb_plaid_link_token", JSON.stringify({ token:"link-production-xyz", at:Date.now() }));
      window.__plaidCreates = [];
      window.Plaid = { create: (cfg) => { window.__plaidCreates.push({ token:cfg.token, receivedRedirectUri:cfg.receivedRedirectUri }); return { open(){} }; } };
    } }
  );
  await page.waitForFunction(() => window.__plaidCreates.length === 1);
  const call = await page.evaluate(() => window.__plaidCreates[0]);
  assert.equal(call.token, "link-production-xyz");
  assert.match(call.receivedRedirectUri, /oauth_state_id=abc123/);
  assert.doesNotMatch(await page.evaluate(() => location.search), /oauth_state_id/); // URL cleaned up
  assert.deepEqual(page.errors, []);
});

test("an expired saved Plaid token asks the person to connect again instead of opening Link", async () => {
  const page = await openApp(
    { missingTables: [], tables: { bank_connection_status:[], bank_transactions:[], billing:[] } },
    undefined,
    { query: "?oauth_state_id=abc123", init: () => {
      localStorage.setItem("gb_plaid_link_token", JSON.stringify({ token:"old", at:Date.now() - 5*60*60*1000 }));
      window.__plaidCreates = [];
      window.Plaid = { create: (cfg) => { window.__plaidCreates.push(cfg); return { open(){} }; } };
    } }
  );
  assert.match(await toast(page), /timed out/);
  assert.equal(await page.evaluate(() => window.__plaidCreates.length), 0);
});
