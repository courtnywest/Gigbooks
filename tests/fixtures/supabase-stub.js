// A stand-in for supabase-js used by the tests. It serves rows from
// window.__FIXTURE (set by tests/helpers.js) instead of a real database.
(function(){
  const F = window.__FIXTURE || {};
  const tables = F.tables || {};
  const user = Object.assign({ id:"11111111-2222-3333-4444-555555555555", email:"creator@example.com",
    user_metadata:{ full_name:"Test Creator", terms_version:"2026-11" }, created_at:"2025-01-01T00:00:00Z" }, F.user || {});
  const ok = (data) => Promise.resolve({ data: data === undefined ? {} : data, error:null });

  function query(table){
    let rows = (tables[table] || []).slice();
    let inserted = null;
    const filters = [];
    const missing = F.missingTables && F.missingTables.includes(table);
    const result = () => missing ? { data:null, error:{ message:`relation "${table}" does not exist` } } : { data:rows, error:null };
    const chain = new Proxy(function(){}, {
      get(_, k){
        if(k === "then"){ const p = Promise.resolve(result()); return p.then.bind(p); }
        if(k === "maybeSingle" || k === "single") return () => Promise.resolve(missing ? result()
          : (inserted && F.failInserts && F.failInserts.includes(table)) ? { data:null, error:{ code:"42501", message:`permission denied for table ${table}` } }
          : { data: inserted || rows[0] || null, error:null });
        if(k === "insert") return (row) => {
          (window.__inserts = window.__inserts || []).push({ table, row });
          inserted = Object.assign({ id:"row-" + Math.random().toString(36).slice(2) }, Array.isArray(row) ? row[0] : row);
          return chain;
        };
        if(k === "update") return (patch) => { (window.__updates = window.__updates || []).push({ table, values: JSON.parse(JSON.stringify(patch)), filters }); inserted = Object.assign({}, rows[0] || {}, patch); return chain; };
        if(k === "eq") return (col, val) => { filters.push([col, val]); return chain; };
        return () => chain;
      }
    });
    return chain;
  }

  window.supabase = { createClient(){ return {
    from: query,
    rpc: (name) => Promise.resolve((F.rpc && name in F.rpc) ? { data:F.rpc[name], error:null } : { data:null, error:{ message:"function not found" } }),
    channel: () => ({ on(){ return this; }, subscribe(){ return this; } }),
    storage: { from: () => ({ upload: (path, file) => { (window.__uploads = window.__uploads || []).push({ path, type: file && file.type }); return ok({ path }); }, createSignedUrl: () => ok({ signedUrl:"about:blank" }), getPublicUrl: () => ({ data:{ publicUrl:"" } }) }) },
    functions: { invoke: (name, opts) => { (window.__invokes = window.__invokes || []).push({ name, body: opts && opts.body }); return Promise.resolve((F.functions && name in F.functions) ? { data:F.functions[name], error:null } : { data:null, error:{ context:{ status:404 } } }); } },
    auth: {
      getSession: () => ok({ session: F.loggedOut ? null : { user } }),
      getUser: () => ok({ user }),
      onAuthStateChange: () => ({ data:{ subscription:{ unsubscribe(){} } } }),
      mfa: { getAuthenticatorAssuranceLevel: () => ok(F.aal || { currentLevel:"aal1", nextLevel:"aal1" }), listFactors: () => ok({ totp:[], all:[] }) },
      signOut: ok, signInWithPassword: ok, signUp: (args) => { window.__signUp = args; return ok({ user, session:null }); }, resetPasswordForEmail: ok, updateUser: (args) => { (window.__updateUser = window.__updateUser || []).push(args); return ok({ user }); }
    }
  }; } };
})();
