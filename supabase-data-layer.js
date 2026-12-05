/* ===========================================================================
   Personday Monitor — Supabase data layer (replaces IndexedDB entirely)
   Injected before the app script. Provides a drop-in implementation of the
   readAll / readKey / readIndex / writeAtomic / putOne primitives over
   Supabase PostgREST, plus Supabase Auth, Realtime, and a one-time
   IndexedDB -> Supabase migration reader.
   The app's own IndexedDB functions are replaced to delegate here.
   =========================================================================== */
window.SUPABASE_URL = "https://rotwavgqlnrpaxxxwjtb.supabase.co";
window.SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJvdHdhdmdxbG5ycGF4eHh3anRiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYzNjg0NjQsImV4cCI6MjExMTk0NDQ2NH0.LHrg_wirHRlYZ6WQ1dFAvI66lwzA-A6Ae4fzJTdcSZA";

window.SB = (function () {
  "use strict";
  var client = null;
  var authProfile = null;      // {id, auth_id, full_name, username, role, active}
  var realtimeChannel = null;
  var refreshHook = null;      // set by app to debounce refreshState on realtime

  // Remember-me storage adapter: sessions persist in localStorage when the user
  // opts into "Remember me", otherwise in sessionStorage (cleared on tab close).
  function pdmAuthStorage() {
    var remember = true;
    try { remember = localStorage.getItem("pdm-remember") !== "0"; } catch (_) {}
    var store = remember ? localStorage : sessionStorage;
    return {
      getItem: function (k) { return store.getItem(k); },
      setItem: function (k, v) { store.setItem(k, v); },
      removeItem: function (k) { store.removeItem(k); }
    };
  }
  // customFetch: this Supabase gateway does not route /auth/v1/refresh (404) and
  // expects grant_type in the query string. Rewrite supabase-js's auto-refresh
  // to /auth/v1/token?grant_type=refresh_token so session refresh works.
  function pdmCustomFetch(url, init) {
    try {
      var u = new URL(url, (typeof window !== "undefined" && window.location && window.location.origin) || "https://example.com");
      if (u.pathname.indexOf("/auth/v1/refresh") !== -1) {
        u.pathname = u.pathname.replace(/\/auth\/v1\/refresh\/?$/, "/auth/v1/token");
        u.searchParams.set("grant_type", "refresh_token");
        return fetch(u.toString(), init);
      }
      if (u.pathname.indexOf("/auth/v1/token") !== -1) {
        // Defensive: ensure grant_type is present in the query if the body has it.
        var grant = null;
        if (init && init.body) {
          try { grant = JSON.parse(init.body).grant_type; } catch (_) {}
        }
        if (grant && !u.searchParams.has("grant_type")) {
          u.searchParams.set("grant_type", grant);
        }
        return fetch(u.toString(), init);
      }
    } catch (_) {}
    return fetch(url, init);
  }
  function getClient() {
    if (client) return client;
    if (typeof supabase === "undefined") throw new Error("Supabase client library failed to load.");
    client = supabase.createClient(window.SUPABASE_URL, window.SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        flow: "pkce",
        storage: pdmAuthStorage(),
        fetch: pdmCustomFetch
      },
      db: { schema: "public" },
      global: { headers: { "x-client-info": "personday-monitor" } }
    });
    return client;
  }

  /* ---------- store -> table mapping ---------- */
  var STORE_TABLE = {
    works: "works",
    musterRolls: "muster_rolls",
    estimateRevisions: "estimate_revisions",
    archiveHistory: "archive_history",
    syncHistory: "sync_history",
    audit: "audit_log",
    settings: "settings",
    musterRollRevisions: "muster_roll_revisions",
    workNotes: "work_notes",
    workDocuments: "work_documents"
  };
  function tableFor(store) { return STORE_TABLE[store]; }

  /* index name -> column */
  var INDEX_COL = {
    works: { byWorkCode: "work_code_key", byStatus: "status", byPanchayat: "panchayat_id",
             byNormalizedWorkCode: "normalized_work_code_key", byCategory: "category" },
    musterRolls: { byWorkId: "work_id", byWorkRoll: "work_roll_key", byEntryDate: "entry_date",
                   byMusterDate: "muster_roll_date" },
    estimateRevisions: { byWorkId: "work_id" },
    archiveHistory: { byWorkId: "work_id" },
    syncHistory: { bySyncDate: "sync_at" },
    audit: { byWorkId: "work_id", byAuditDate: "at" },
    settings: { byKey: "key" },
    musterRollRevisions: { byWorkId: "work_id", byRollId: "roll_id" },
    workNotes: { byWorkId: "work_id", byCreatedAt: "created_at" },
    workDocuments: { byWorkId: "work_id", byCreatedAt: "created_at" },
    user_profiles: { byUsername: "username_key", byRole: "role" }
  };
  function indexColumn(store, indexName) {
    return (INDEX_COL[store] && INDEX_COL[store][indexName]) || indexName;
  }

  /* ---------- row <-> record mapping ---------- */
  function snake(s) { return s.replace(/[A-Z]/g, function (m) { return "_" + m.toLowerCase(); }); }
  function camel(s) { return s.replace(/_([a-z])/g, function (_, c) { return c.toUpperCase(); }); }

  var COLUMNS = {
    works: ["id","panchayat_id","work_code","work_code_key","normalized_work_code_key","work_name","category","approved_persondays_units","approved_persondays","utilized_persondays_units","utilized_persondays","status","registration_date","start_date","administrative_approval","administrative_approval_date","technical_approval","technical_approval_date","remarks","source","is_demo","closed_at","closed_by","closure_remarks","deleted_at","deleted_by","deleted_by_id","deletion_reason","updated_by","updated_by_id","created_at","updated_at"],
    muster_rolls: ["id","work_id","panchayat_id","legacy_identifier","work_roll_key","muster_roll_date","start_date","end_date","entry_date","persondays_units","persondays","remarks","entry_status","source","is_demo","balance_before_units","balance_after_units","corrected_at","owner_auth_id","deleted_at","deleted_by","deleted_by_id","deletion_reason","updated_by","updated_by_id","created_by","created_at","updated_at"],
    estimate_revisions: ["id","work_id","panchayat_id","reason","before_data","after_data","changed_by","changed_at","created_at"],
    archive_history: ["id","work_id","panchayat_id","action","action_date","remarks","actor","created_at"],
    sync_history: ["id","panchayat_id","sync_at","status","import_type","file_name","new_works","updated_works","new_rolls","skipped","errors","summary","created_at"],
    audit_log: ["id","panchayat_id","action","entity_type","entity_id","work_id","at","actor","details","before_data","after_data","created_at"],
    settings: ["key","value","updated_at"],
    muster_roll_revisions: ["id","work_id","roll_id","panchayat_id","reason","before_data","after_data","changed_by","changed_at","created_at"],
    work_notes: ["id","work_id","panchayat_id","note_text","author","created_at"],
    work_documents: ["id","work_id","panchayat_id","name","type","size","storage_path","author","created_at"]
  };

  function toRow(store, rec) {
    var t = tableFor(store);
    if (store === "settings") return { key: rec.key, value: rec };
    var allowed = COLUMNS[t] || [];
    var row = {};
    for (var k in rec) {
      if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
      var col = snake(k);
      if (k === "before") col = "before_data";
      else if (k === "after") col = "after_data";
      else if (t === "work_notes" && k === "text") col = "note_text";
      if (allowed.indexOf(col) === -1) continue;       // never send unknown columns
      row[col] = rec[k];
    }
    if (store === "musterRolls" && !row.owner_auth_id) row.owner_auth_id = currentAuthId();
    return row;
  }
  function fromRow(store, row) {
    if (store === "settings") return row.value;
    var out = {};
    for (var k in row) {
      if (!Object.prototype.hasOwnProperty.call(row, k)) continue;
      var f = camel(k);
      out[f] = row[k];
    }
    return out;
  }

  /* ---------- auth helpers ---------- */
  function currentAuthId() { return authProfile && authProfile.auth_id ? authProfile.auth_id : null; }
  function currentRole() { return authProfile ? authProfile.role : null; }
  function isAdminUser() { return authProfile && authProfile.role === "administrator" && authProfile.active; }
  function setAuthProfile(p) { authProfile = p || null; }
  function getAuthProfile() { return authProfile; }

  async function loadProfile() {
    var c = getClient();
    var uid = (c.auth.getUser && await c.auth.getUser()) || {};
    var uid2 = uid.data && uid.data.user ? uid.data.user.id : null;
    if (!uid2) { var s = c.auth.getSession(); uid2 = s && s.data && s.data.session ? s.data.session.user.id : null; }
    if (!uid2) return null;
    var res = await c.from("user_profiles").select("*").eq("auth_id", uid2).maybeSingle();
    if (res.error) throw res.error;
    setAuthProfile(res.data || null);
    return authProfile;
  }

  /* ---------- reads ---------- */
  function reqObj() { var r = {}; return r; }
  function doRead(t, col, val, store) {
    var r = {};
    getClient().from(t).select("*").eq(col, val)
      .then(function (res) {
        if (res.error) { if (r.onerror) r.onerror(res.error); return; }
        var rows = (res.data || []).map(function (x) { return fromRow(store, x); });
        if (r.onsuccess) r.onsuccess(rows[0] || null);
      })
      .catch(function (e) { if (r.onerror) r.onerror(e); });
    return r;
  }
  function doReadAll(t, store) {
    var r = {};
    getClient().from(t).select("*")
      .then(function (res) {
        if (res.error) { if (r.onerror) r.onerror(res.error); return; }
        if (r.onsuccess) r.onsuccess((res.data || []).map(function (x) { return fromRow(store, x); }));
      })
      .catch(function (e) { if (r.onerror) r.onerror(e); });
    return r;
  }
  function doReadAllFiltered(t, col, val, store) {
    var r = {};
    getClient().from(t).select("*").eq(col, val)
      .then(function (res) {
        if (res.error) { if (r.onerror) r.onerror(res.error); return; }
        if (r.onsuccess) r.onsuccess((res.data || []).map(function (x) { return fromRow(store, x); }));
      })
      .catch(function (e) { if (r.onerror) r.onerror(e); });
    return r;
  }

  function readAll(store) {
    return new Promise(function (resolve, reject) {
      var r = doReadAll(tableFor(store), store);
      r.onsuccess = function (d) { resolve(d || []); };
      r.onerror = function (e) { reject(e); };
    });
  }
  function readKey(store, key) {
    return new Promise(function (resolve, reject) {
      var t = tableFor(store);
      var col = store === "settings" ? "key" : "id";
      var r = doRead(t, col, key, store);
      r.onsuccess = function (d) { resolve(d); };
      r.onerror = function (e) { reject(e); };
    });
  }
  function readIndex(store, indexName, value) {
    return new Promise(function (resolve, reject) {
      var t = tableFor(store) || store;
      var col = indexColumn(store, indexName);
      var r = doReadAllFiltered(t, col, value, store);
      r.onsuccess = function (d) { resolve(d || []); };
      r.onerror = function (e) { reject(e); };
    });
  }

  /* ---------- writes (transaction shim) ---------- */
  function makeTx(stores) {
    var pending = [];
    var executorDone = false, settled = false, failError = null, result;
    var resolveTx, rejectTx;
    var promise = new Promise(function (res, rej) { resolveTx = res; rejectTx = rej; });

    function maybeComplete() {
      if (executorDone && pending.length === 0 && !settled) { settled = true; resolveTx(result); }
    }
    function addWrite(p) {
      pending.push(p);
      p.then(function () {
        var i = pending.indexOf(p); if (i >= 0) pending.splice(i, 1);
        maybeComplete();
      }, function (err) {
        if (!settled) { failError = err; settled = true; rejectTx(failError); }
      });
    }
    function doWrite(store, rec) {
      var t = tableFor(store);
      var isSettings = store === "settings";
      var row = toRow(store, rec);
      var p = getClient().from(t).upsert(row, { onConflict: isSettings ? "key" : "id" })
        .then(function (res) { if (res.error) throw res.error; });
      addWrite(p);
    }
    function doDelete(store, key) {
      var t = tableFor(store);
      var isSettings = store === "settings";
      var p = getClient().from(t).delete().eq(isSettings ? "key" : "id", key)
        .then(function (res) { if (res.error) throw res.error; });
      addWrite(p);
    }
    function makeStore(store) {
      var t = tableFor(store);
      var isSettings = store === "settings";
      return {
        get: function (key) { return doRead(t, isSettings ? "key" : "id", key, store); },
        getAll: function () { return doReadAll(t, store); },
        put: function (rec) { doWrite(store, rec); },
        add: function (rec) { doWrite(store, rec); },
        delete: function (key) { doDelete(store, key); },
        index: function (name) {
          var col = indexColumn(store, name);
          return {
            get: function (v) { return doRead(t, col, v, store); },
            getAll: function (v) { return doReadAllFiltered(t, col, v, store); }
          };
        }
      };
    }
    var tx = {
      objectStore: function (store) { return makeStore(store); },
      abort: function () { if (!settled) { settled = true; rejectTx(failError || new Error("Transaction aborted.")); } },
      oncomplete: function () {}, onabort: function () {}, onerror: function () {},
      _setResult: function (v) { result = v; },
      _setDone: function () { executorDone = true; maybeComplete(); },
      _fail: function (err) { if (!settled) { failError = err; settled = true; rejectTx(failError); } }
    };
    return { tx: tx, promise: promise };
  }

  function writeAtomic(stores, executor) {
    var m = makeTx(stores);
    var tx = m.tx;
    try {
      executor(tx,
        function (v) { tx._setResult(v); tx._setDone(); },
        function (err) { tx._fail(err || new Error("Transaction failed.")); }
      );
    } catch (err) { tx._fail(err); }
    return m.promise;
  }
  function putOne(store, record) {
    return writeAtomic([store], function (tx, set) { tx.objectStore(store).put(record); set(record); });
  }

  /* ---------- open (replaces IndexedDB open) ---------- */
  function openDatabase() { getClient(); return Promise.resolve({ __supabase: true }); }

  /* ---------- auth actions ---------- */
  function signIn(email, password) { return getClient().auth.signInWithPassword({ email: email, password: password }); }
  function signUp(email, password, data) { return getClient().auth.signUp({ email: email, password: password, options: { data: data || {} } }); }
  function signOut() { return getClient().auth.signOut(); }
  function updatePassword(password) { return getClient().auth.updateUser({ password: password }); }

  async function getAccessToken() {
    var s = getClient().auth.getSession();
    var sess = s && s.data && s.data.session;
    return sess ? sess.access_token : null;
  }
  async function setSession(session) { return getClient().auth.setSession(session); }

  // Username/password login via the secure backend. Returns {session, authId, username, fullName, mustChangePassword}.
  async function loginWithUsername(username, password) {
    var res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: username, password: password })
    });
    var txt = await res.text();
    var data = null; try { data = JSON.parse(txt); } catch (_) {}
    if (!res.ok) throw new Error((data && data.error) || ("Sign-in failed (" + res.status + ")."));
    return data;
  }
  // First-administrator bootstrap via the secure backend.
  async function bootstrapAdmin(payload) {
    var res = await fetch("/api/auth/bootstrap", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    var txt = await res.text();
    var data = null; try { data = JSON.parse(txt); } catch (_) {}
    if (!res.ok) throw new Error((data && data.error) || ("Administrator setup failed (" + res.status + ")."));
    return data;
  }
  // Secure self password change (verifies current password server-side).
  async function changePassword(currentPassword, newPassword) {
    var token = await getAccessToken();
    var res = await fetch("/api/auth/change-password", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + (token || "") },
      body: JSON.stringify({ currentPassword: currentPassword, newPassword: newPassword })
    });
    var txt = await res.text();
    var data = null; try { data = JSON.parse(txt); } catch (_) {}
    if (!res.ok) throw new Error((data && data.error) || ("Password change failed (" + res.status + ")."));
    return data;
  }
  async function adminExists() {
    var c = getClient();
    var res = await c.rpc("has_administrator");
    if (res.error) return false;
    return Boolean(res.data);
  }
  async function createUserViaApi(payload) {
    var token = await getAccessToken();
    var res = await fetch("/api/admin/users", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + (token || "") },
      body: JSON.stringify(Object.assign({ action: "create" }, payload))
    });
    var txt = await res.text();
    var data = null; try { data = JSON.parse(txt); } catch (_) {}
    if (!res.ok) throw new Error((data && data.error) || ("User creation failed (" + res.status + ")."));
    return data;
  }
  async function updateUserViaApi(payload) {
    var token = await getAccessToken();
    var res = await fetch("/api/admin/users", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + (token || "") },
      body: JSON.stringify(payload)
    });
    var txt = await res.text();
    var data = null; try { data = JSON.parse(txt); } catch (_) {}
    if (!res.ok) throw new Error((data && data.error) || ("User update failed (" + res.status + ")."));
    return data;
  }
  async function deleteUserViaApi(authId) {
    var token = await getAccessToken();
    var res = await fetch("/api/admin/users", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + (token || "") },
      body: JSON.stringify({ authId: authId })
    });
    if (!res.ok) { var t = await res.text(); throw new Error(t || "User deletion failed."); }
    return true;
  }
  async function adminResetPassword(authId) {
    var token = await getAccessToken();
    var res = await fetch("/api/admin/users", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + (token || "") },
      body: JSON.stringify({ action: "reset-password", authId: authId })
    });
    var txt = await res.text();
    var data = null; try { data = JSON.parse(txt); } catch (_) {}
    if (!res.ok) throw new Error((data && data.error) || ("Password reset failed (" + res.status + ")."));
    return data;
  }
  async function listProfiles() {
    var c = getClient();
    var res = await c.from("user_profiles").select("*").order("created_at", { ascending: true });
    if (res.error) throw res.error;
    return (res.data || []).map(function (p) {
      return { id: p.id, authId: p.auth_id, fullName: p.full_name, username: p.username,
               usernameKey: p.username_key, role: p.role, active: p.active, legacyActorId: p.legacy_actor_id };
    });
  }

  /* ---------- realtime ---------- */
  function setRefreshHook(fn) { refreshHook = fn; }
  function startRealtime() {
    if (realtimeChannel) return;
    var c = getClient();
    var tables = ["works", "muster_rolls", "estimate_revisions", "archive_history",
                  "sync_history", "audit_log", "settings", "work_notes", "work_documents"];
    realtimeChannel = c.channel("personday-realtime");
    tables.forEach(function (t) {
      realtimeChannel.on("postgres_changes", { event: "*", schema: "public", table: t }, function () {
        if (refreshHook) refreshHook();
      });
    });
    realtimeChannel.subscribe();
  }
  function stopRealtime() {
    if (realtimeChannel) { try { realtimeChannel.unsubscribe(); } catch (_) {} realtimeChannel = null; }
  }

  /* ---------- one-time IndexedDB -> Supabase migration ---------- */
  var MIGRATION_FLAG = "supabase_migrated_v1";
  function legacyOpen() {
    return new Promise(function (resolve, reject) {
      if (!("indexedDB" in window)) return reject(new Error("IndexedDB unavailable for migration."));
      var req = indexedDB.open("moonnilavu-vbgramg-personday-monitor-v1", 3);
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error("Could not open legacy IndexedDB.")); };
    });
  }
  function legacyReadAll(db, store) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(store, "readonly");
      var r = tx.objectStore(store).getAll();
      r.onsuccess = function () { resolve(r.result || []); };
      r.onerror = function () { reject(r.error); };
    });
  }
  async function hasLocalData() {
    try {
      var db = await legacyOpen();
      var works = await legacyReadAll(db, "works");
      db.close();
      return works.length > 0;
    } catch (_) { return false; }
  }
  async function migrateFromIndexedDB() {
    var report = { stores: {}, total: 0, errors: [] };
    try {
      var db = await legacyOpen();
      var stores = ["works", "musterRolls", "estimateRevisions", "archiveHistory", "syncHistory",
                    "audit", "settings", "musterRollRevisions", "workNotes", "workDocuments"];
      for (var i = 0; i < stores.length; i++) {
        var store = stores[i];
        var recs = await legacyReadAll(db, store);
        if (!recs.length) { report.stores[store] = 0; continue; }
        var t = tableFor(store);
        var rows = recs.map(function (r) { return toRow(store, r); });
        var res = await getClient().from(t).upsert(rows, { onConflict: store === "settings" ? "key" : "id" });
        if (res.error) { report.errors.push(store + ": " + res.error.message); report.stores[store] = 0; }
        else { report.stores[store] = rows.length; report.total += rows.length; }
      }
      db.close();
      // mark migrated so we don't repeat
      await getClient().from("settings").upsert({ key: MIGRATION_FLAG, value: { done: true, at: new Date().toISOString(), report: report } }, { onConflict: "key" });
    } catch (err) {
      report.errors.push(String(err && err.message ? err.message : err));
    }
    return report;
  }

  return {
    getClient: getClient, openDatabase: openDatabase,
    readAll: readAll, readKey: readKey, readIndex: readIndex,
    writeAtomic: writeAtomic, putOne: putOne,
    signIn: signIn, signUp: signUp, signOut: signOut, updatePassword: updatePassword,
    getAccessToken: getAccessToken, setSession: setSession,
    loginWithUsername: loginWithUsername, bootstrapAdmin: bootstrapAdmin, changePassword: changePassword,
    loadProfile: loadProfile, isAdminUser: isAdminUser, getAuthProfile: getAuthProfile,
    setAuthProfile: setAuthProfile, currentAuthId: currentAuthId, currentRole: currentRole,
    adminExists: adminExists, createUserViaApi: createUserViaApi, updateUserViaApi: updateUserViaApi,
    deleteUserViaApi: deleteUserViaApi, adminResetPassword: adminResetPassword, listProfiles: listProfiles,
    startRealtime: startRealtime, stopRealtime: stopRealtime, setRefreshHook: setRefreshHook,
    hasLocalData: hasLocalData, migrateFromIndexedDB: migrateFromIndexedDB,
    toRow: toRow, fromRow: fromRow, tableFor: tableFor
  };
})();
