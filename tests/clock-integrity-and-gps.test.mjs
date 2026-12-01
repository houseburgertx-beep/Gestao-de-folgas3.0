import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { createClockLocationReader } from "../src/core/clock-location.js";
import {
  clockAttemptStore,
  discardClockDraft,
  isStaleClockDraft,
  listClockDrafts,
  recordClockDraftError,
  refreshClockDraftLocation,
  saveClockDraft,
} from "../src/core/clock-punch-recovery.js";
import { createClockHandlers } from "../src/core/api-clock.js";
import { FirebaseRuntime, runtime } from "../src/core/runtime.js";

const image = "data:image/jpeg;base64," + Buffer.alloc(1100, 1).toString("base64");
const position = (accuracy = 15, timestamp = Date.now(), lat = -17.0, lng = -39.0) => ({
  timestamp,
  coords: { latitude: lat, longitude: lng, accuracy },
});

test("GPS aciona fallback de rede imediatamente quando watchPosition falha em ambiente interno (code 2)", async () => {
  let fallbackAt = 0;
  const startedAt = Date.now();
  const receivedOptions = [];
  const reader = createClockLocationReader(
    {
      watchPosition: (_ok, fail, cfg) => {
        receivedOptions.push({ kind: "watch", ...cfg });
        queueMicrotask(() => fail({ code: 2 }));
        return 1;
      },
      clearWatch: () => {},
      getCurrentPosition: (ok, _fail, cfg) => {
        fallbackAt = Date.now() - startedAt;
        receivedOptions.push({ kind: "fallback", ...cfg });
        ok(position(40));
      },
    },
    { fallbackDelay: 500, timeout: 1000 },
  );
  const result = await reader();
  assert.equal(result.coords.accuracy, 40);
  assert.ok(fallbackAt < 250, `fallback deveria rodar imediatamente, levou ${fallbackAt}ms`);
  assert.equal(receivedOptions[1].enableHighAccuracy, false);
  assert.ok(receivedOptions[1].maximumAge > 0);
});

test("GPS mantém leitura válida durante 60s de selfie, expõe peek() real e força maximumAge 0 em fresh", async () => {
  const seenMaxAge = [];
  let calls = 0;
  const reader = createClockLocationReader({
    getCurrentPosition: (ok, _fail, cfg) => {
      calls++;
      seenMaxAge.push(cfg.maximumAge);
      ok(position(22, Date.now() - 45000));
    },
  });
  assert.equal(reader.peek(), null);
  const first = await reader();
  assert.equal(first.coords.accuracy, 22);
  assert.equal(reader.peek()?.coords.accuracy, 22);
  assert.equal((await reader()).coords.accuracy, 22);
  assert.equal(calls, 1);

  await reader({ fresh: true });
  assert.equal(calls, 2);
  assert.equal(seenMaxAge[1], 0);
});

test("refreshClockDraftLocation aceita leitura dentro da janela de 60s, registra erro e detecta rascunho antigo", async () => {
  const uid = "integrity-draft-owner";
  const requestId = "aaaa1111-bbbb-2222-cccc-333344445555";
  try {
    const capturedAt = new Date().toISOString();
    await saveClockDraft(uid, {
      requestId,
      capturedAt,
      payload: { selfieDataUrl: image, expectedAction: "ENTRADA", requestId, capturedAt },
    });
    const refreshed = await refreshClockDraftLocation(uid, requestId, position(25, Date.now() - 45000));
    assert.equal(refreshed.requiresLocationRefresh, false);
    assert.equal(refreshed.payload.accuracy, 25);

    await recordClockDraftError(uid, requestId, Object.assign(new Error("Falha temporária"), { code: "database/server-unavailable" }));
    const [stored] = await listClockDrafts(uid);
    assert.equal(stored.lastError, "Falha temporária");
    assert.equal(stored.lastErrorCode, "database/server-unavailable");
    assert.equal(isStaleClockDraft(stored), false);
    assert.equal(isStaleClockDraft({ capturedAt: new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString() }), true);
  } finally {
    await discardClockDraft(uid, requestId);
    assert.equal((await listClockDrafts(uid)).length, 0);
  }
});

test("requestServerRecord renova token Firebase automaticamente em 401 antes de falhar o ponto", async () => {
  const app = new FirebaseRuntime({ databaseURL: "https://example.firebaseio.com" }, "gestao-folgas/v2");
  let tokenCall = 0;
  app.auth = {
    currentUser: {
      uid: "owner-401",
      getIdToken: async (force) => {
        tokenCall++;
        return force ? "fresh-token" : "expired-token";
      },
    },
  };
  const tokensSeen = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const token = new URL(url).searchParams.get("auth");
    tokensSeen.push(token);
    if (token === "expired-token") {
      return new Response(JSON.stringify({ error: "Auth token is expired" }), { status: 401 });
    }
    return new Response(options.body || "null", { status: 200, headers: { ETag: '"etag-1"' } });
  };
  try {
    const res = await app.requestServerRecord("RegistrosPonto", "req-401-recovery", {
      method: "PUT",
      body: { RegistroPontoID: "req-401-recovery", RequestID: "req-401-recovery" },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(tokensSeen, ["expired-token", "fresh-token"]);
    assert.equal(tokenCall, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("validação pré-upload impede selfie órfã no Drive quando LocaisPonto não atende regra RTDB coarse-contained", async () => {
  const names = [
    "auth", "requireProfile", "getById", "getByIdFromServer",
    "requestServerRecord", "createClockRecord", "listWhere",
    "list", "listPeriods", "create", "invalidateTableCache", "invoke",
  ];
  const original = Object.fromEntries(names.map((name) => [name, runtime[name]]));
  const originalFetch = globalThis.fetch;
  const requestId = "bbbb1111-cccc-2222-dddd-333344445555";
  let driveUploads = 0;
  runtime.auth = { currentUser: { uid: "rule-owner", getIdToken: async () => "token" } };
  runtime.requireProfile = async () => ({
    UsuarioID: "rule-owner", FuncionarioID: "emp-rule", LojaID: "store-rule", Perfil: "Colaborador", Ativo: true,
  });
  runtime.getById = async (table) => (table === "Funcionarios"
    ? { FuncionarioID: "emp-rule", LojaID: "store-rule", Nome: "Maria", Ativo: true }
    : null);
  // RaioMetros como string passaria no cliente sem checagem estrita, mas RTDB exige isNumber() em coarse-contained!
  runtime.listWhere = async () => [{
    LocalPontoID: "loc-string-radius", LojaID: "store-rule",
    Latitude: -17, Longitude: -39, RaioMetros: "10000", Ativo: true,
  }];
  runtime.list = async () => [];
  runtime.listPeriods = async () => [];
  runtime.requestServerRecord = async () => ({ data: null, etag: '"empty"' });
  runtime.getByIdFromServer = async () => null;
  runtime.createClockRecord = async (record) => record;
  runtime.invalidateTableCache = () => {};
  runtime.invoke = async () => {};
  globalThis.fetch = async () => {
    driveUploads++;
    return new Response(JSON.stringify({ ok: true, fileId: "must-not-exist" }));
  };
  try {
    const handler = createClockHandlers().registerTimeClockPunch;
    await assert.rejects(
      handler([{
        requestId,
        capturedAt: new Date().toISOString(),
        expectedAction: "ENTRADA",
        latitude: -17,
        longitude: -39,
        accuracy: 1200,
        selfieDataUrl: image,
      }]),
      (error) => error.code === "clock/location-imprecise" && error.geoValidated === false,
    );
    assert.equal(driveUploads, 0, "nenhuma foto pode ser enviada ao Google Drive quando a regra RTDB recusaria o registro");
    assert.equal(await clockAttemptStore.get("rule-owner", requestId), null);
  } finally {
    await discardClockDraft("rule-owner", requestId);
    Object.assign(runtime, original);
    globalThis.fetch = originalFetch;
  }
});

test("falha transitória no PUT após upload ao Drive faz retry automático sem duplicar foto e normaliza LojaID canônico", async () => {
  const names = [
    "auth", "requireProfile", "getById", "getByIdFromServer",
    "requestServerRecord", "createClockRecord", "listWhere",
    "list", "listPeriods", "create", "invalidateTableCache", "invoke",
  ];
  const original = Object.fromEntries(names.map((name) => [name, runtime[name]]));
  const originalFetch = globalThis.fetch;
  const requestId = "cccc1111-dddd-2222-eeee-333344445555";
  const savedRecords = [];
  let driveUploads = 0;
  let putAttempts = 0;
  runtime.auth = { currentUser: { uid: "retry-put-owner", getIdToken: async () => "token" } };
  // access tem LojaID string "7", enquanto Funcionarios tem número 7
  runtime.requireProfile = async () => ({
    UsuarioID: "retry-put-owner", FuncionarioID: "emp-7", LojaID: "7", Perfil: "Colaborador", Ativo: true,
  });
  runtime.getById = async (table) => (table === "Funcionarios"
    ? { FuncionarioID: "emp-7", LojaID: 7, Nome: "Carlos", Ativo: true }
    : null);
  runtime.listWhere = async () => [{
    LocalPontoID: "loc-7", LojaID: "7", Latitude: -17, Longitude: -39, RaioMetros: 150, Ativo: true,
  }];
  runtime.list = async () => [];
  runtime.listPeriods = async () => [];
  runtime.requestServerRecord = async () => ({ data: null, etag: '"etag-old"' });
  runtime.getByIdFromServer = async () => savedRecords[0] || null;
  runtime.createClockRecord = async (record) => {
    putAttempts++;
    if (putAttempts === 1) {
      throw Object.assign(new Error("oscilação temporária"), { code: "database/server-unavailable" });
    }
    savedRecords.push(record);
    return record;
  };
  runtime.invalidateTableCache = () => {};
  runtime.invoke = async () => {};
  globalThis.fetch = async () => {
    driveUploads++;
    return new Response(JSON.stringify({ ok: true, fileId: "drive-file-single" }));
  };
  try {
    const handler = createClockHandlers().registerTimeClockPunch;
    const res = await handler([{
      requestId,
      capturedAt: new Date().toISOString(),
      expectedAction: "ENTRADA",
      latitude: -17,
      longitude: -39,
      accuracy: 18,
      selfieDataUrl: image,
    }]);
    assert.equal(driveUploads, 1);
    assert.equal(putAttempts, 2);
    assert.strictEqual(res.data.LojaID, "7", "LojaID deve manter o tipo string canônico do perfil access");
    assert.equal(res.data.SelfieDriveFileID, "drive-file-single");
    assert.equal(await clockAttemptStore.get("retry-put-owner", requestId), null);
  } finally {
    await discardClockDraft("retry-put-owner", requestId);
    Object.assign(runtime, original);
    globalThis.fetch = originalFetch;
  }
});

test("tentativa anterior bloqueada por permission-denied aceita novo GPS e reutiliza foto já salva no Drive", async () => {
  const names = [
    "auth", "requireProfile", "getById", "getByIdFromServer",
    "requestServerRecord", "createClockRecord", "listWhere",
    "list", "listPeriods", "create", "invalidateTableCache", "invoke",
  ];
  const original = Object.fromEntries(names.map((name) => [name, runtime[name]]));
  const originalFetch = globalThis.fetch;
  const requestId = "dddd1111-eeee-2222-ffff-333344445555";
  const savedRecords = [];
  let driveUploads = 0;
  runtime.auth = { currentUser: { uid: "perm-recover-owner", getIdToken: async () => "token" } };
  runtime.requireProfile = async () => ({
    UsuarioID: "perm-recover-owner", FuncionarioID: "emp-r", LojaID: "store-r", Perfil: "Colaborador", Ativo: true,
  });
  runtime.getById = async (table) => (table === "Funcionarios"
    ? { FuncionarioID: "emp-r", LojaID: "store-r", Nome: "Ana", Ativo: true }
    : null);
  runtime.listWhere = async () => [{
    LocalPontoID: "loc-r", LojaID: "store-r", Latitude: -17, Longitude: -39, RaioMetros: 150, Ativo: true,
  }];
  runtime.list = async () => [];
  runtime.listPeriods = async () => [];
  runtime.requestServerRecord = async () => ({ data: null, etag: '"empty"' });
  runtime.getByIdFromServer = async () => savedRecords[0] || null;
  runtime.createClockRecord = async (record) => {
    savedRecords.push(record);
    return record;
  };
  runtime.invalidateTableCache = () => {};
  runtime.invoke = async () => {};
  globalThis.fetch = async () => {
    driveUploads++;
    return new Response(JSON.stringify({ ok: true, fileId: "should-not-reupload" }));
  };
  try {
    const capturedAt = new Date(Date.now() - 60000).toISOString();
    await clockAttemptStore.put("perm-recover-owner", {
      requestId,
      employeeId: "emp-r",
      day: capturedAt.slice(0, 10),
      type: "ENTRADA",
      createdAt: capturedAt,
      lastErrorCode: "database/permission-denied",
      selfie: { fileId: "existing-drive-file", fileUrl: "https://drive.google.com/file/d/existing-drive-file/view", fileName: "a.jpg", uploadedAt: capturedAt },
      record: {
        RegistroPontoID: requestId, RequestID: requestId, FuncionarioID: "emp-r", LojaID: "store-r",
        Data: capturedAt.slice(0, 10), TipoMarcacao: "ENTRADA", DataHora: capturedAt,
        Latitude: -17, Longitude: -39, PrecisaoMetros: 800, Status: "Válido", SelfieStorage: "Google Drive",
      },
    });
    const handler = createClockHandlers().registerTimeClockPunch;
    const res = await handler([{
      requestId,
      latitude: -17,
      longitude: -39,
      accuracy: 20,
      locationTimestamp: Date.now(),
    }]);
    assert.equal(driveUploads, 0, "não deve reenviar segunda selfie quando já existe fileId confirmado");
    assert.equal(res.data.SelfieDriveFileID, "existing-drive-file");
    assert.equal(res.data.PrecisaoMetros, 20);
    assert.equal(res.data.LocalizacaoValidacao, "precise");
  } finally {
    await discardClockDraft("perm-recover-owner", requestId);
    Object.assign(runtime, original);
    globalThis.fetch = originalFetch;
  }
});

test("verifyOrDiscardTimeClockAttempt recupera ponto já confirmado no servidor e descarta só quando ausente", async () => {
  const names = ["auth", "requireProfile", "getByIdFromServer", "invalidateTableCache"];
  const original = Object.fromEntries(names.map((name) => [name, runtime[name]]));
  const requestId = "eeee1111-ffff-2222-aaaa-333344445555";
  runtime.auth = { currentUser: { uid: "discard-owner" } };
  runtime.requireProfile = async () => ({ UsuarioID: "discard-owner", FuncionarioID: "emp-d", LojaID: "store-d" });
  runtime.invalidateTableCache = () => {};
  let serverRecord = null;
  runtime.getByIdFromServer = async () => serverRecord;
  try {
    const handlers = createClockHandlers();
    await saveClockDraft("discard-owner", {
      requestId,
      capturedAt: new Date().toISOString(),
      payload: { selfieDataUrl: image, expectedAction: "ENTRADA", requestId },
    });
    serverRecord = { RegistroPontoID: requestId, RequestID: requestId, FuncionarioID: "emp-d", TipoMarcacao: "ENTRADA" };
    const recovered = await handlers.verifyOrDiscardTimeClockAttempt([{ requestId }]);
    assert.equal(recovered.data.recovered, true);
    assert.equal(recovered.data.discarded, false);
    assert.equal((await listClockDrafts("discard-owner")).length, 0);

    await saveClockDraft("discard-owner", {
      requestId,
      capturedAt: new Date().toISOString(),
      payload: { selfieDataUrl: image, expectedAction: "ENTRADA", requestId },
    });
    serverRecord = null;
    const discarded = await handlers.verifyOrDiscardTimeClockAttempt([{ requestId }]);
    assert.equal(discarded.data.recovered, false);
    assert.equal(discarded.data.discarded, true);
    assert.equal((await listClockDrafts("discard-owner")).length, 0);
  } finally {
    await discardClockDraft("discard-owner", requestId);
    Object.assign(runtime, original);
  }
});

test("UI renova GPS automaticamente se a leitura em cache vencer exatamente no refreshClockDraftLocation e mantém Dialogs sem emojis", async () => {
  const scripts = await readFile(new URL("../src/legacy/Scripts.html", import.meta.url), "utf8");
  const dialogs = await readFile(new URL("../src/legacy/Dialogs.html", import.meta.url), "utf8");

  assert.match(dialogs, /id="clockGpsBar"/);
  assert.match(dialogs, /id="clockGpsRefreshBtn"/);
  assert.match(dialogs, /id="clockSelfieDiscardDraft"/);
  const dialogChunk = dialogs.slice(dialogs.indexOf('id="clockSelfieDialog"'), dialogs.indexOf("</dialog>", dialogs.indexOf('id="clockSelfieDialog"')));
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(dialogChunk), false, "clockSelfieDialog não deve conter emojis");

  const nodes = new Map();
  const gpsOptions = [];
  let draft = null;
  let refreshCalls = 0;
  let invalidated = 0;
  let confirmed = 0;
  const $ = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, { textContent: "", disabled: false, classList: { add() {}, remove() {} } });
    return nodes.get(selector);
  };
  const recovery = {
    listClockDrafts: async () => (draft ? [draft] : []),
    saveClockDraft: async (_uid, value) => {
      draft = { ...value, payload: { ...value.payload }, requiresLocationRefresh: true };
      return draft;
    },
    refreshClockDraftLocation: async (_uid, _id, pos) => {
      refreshCalls++;
      if (refreshCalls === 1) throw new Error("A nova localização não é válida. Tente atualizar novamente.");
      draft = { ...draft, requiresLocationRefresh: false, payload: { ...draft.payload, latitude: pos.coords.latitude, longitude: pos.coords.longitude, accuracy: pos.coords.accuracy } };
      return draft;
    },
    markClockDraftLocationIssue: async () => { draft.requiresLocationRefresh = true; },
    recordClockDraftError: async () => {},
    removeClockDraft: async () => { draft = null; },
  };
  const ctx = {
    $,
    CLOCK_SELFIE_DATA_: image,
    CLOCK_PUNCH_REQUEST_ID_: "ffff1111-aaaa-2222-bbbb-333344445555",
    CLOCK_EXPECTED_ACTION_: "ENTRADA",
    window: {
      __GESTAO_CLOCK_RECOVERY__: recovery,
      __GESTAO_CLOCK_LOCATION__: { invalidate: () => { invalidated++; } },
      dispatchEvent() {},
    },
    Date,
    performance: { now: () => 1 },
    document: { getElementById: () => null },
    setTimeout: () => 0,
    console: { info() {} },
    CustomEvent: function () {},
    clockOwnerUid_: () => "ui-owner",
    getClockPosition_: async (opts) => {
      gpsOptions.push(opts);
      return position(15);
    },
    FN: { clockPunch: "punch" },
    sessionToken: () => "",
    call: async () => ({ TipoMarcacao: "ENTRADA" }),
    setClockButtonsBusy() {},
    closeDialog() {},
    applySavedClockPunch_: () => { confirmed++; },
    bool: Boolean,
    toast() {},
    clockLocationError_: (e) => e.message,
    refreshClockAfterPunch_() {},
  };
  const start = scripts.indexOf("  async function confirmClockPunchWithSelfie_(event)");
  const code = scripts.slice(start, scripts.indexOf("\n  function setClockButtonsBusy", start));
  vm.runInNewContext(code + "\nthis.confirm = confirmClockPunchWithSelfie_;", ctx);
  await ctx.confirm({ preventDefault() {} });
  assert.equal(refreshCalls, 2);
  assert.equal(invalidated, 1);
  assert.deepEqual(gpsOptions.map((o) => Boolean(o.fresh)), [false, true]);
  assert.equal(confirmed, 1);
});

test("CSS da selfie garante que video.hidden nunca cubra o canvas capturado, alinha botões e respeita safe-area do iOS", async () => {
  const css = await readFile(new URL("../src/cozinhaflow.css", import.meta.url), "utf8");
  const scripts = await readFile(new URL("../src/legacy/Scripts.html", import.meta.url), "utf8");
  assert.match(css, /body\s+#clockSelfieDialog\s+\.clock-selfie-stage\s+video\.hidden/);
  assert.match(css, /body\s+#clockSelfieDialog\s+\.clock-selfie-stage\s+canvas\.hidden/);
  assert.match(css, /#clockSelfieDialog\s+\.clock-selfie-stage\s+video,\s*#clockSelfieDialog\s+\.clock-selfie-stage\s+canvas\s*\{[^}]*position:\s*absolute\s*!important/s);
  assert.match(css, /#clockSelfieDialog\s+\.clock-selfie-confirm-row\s+#clockSelfieConfirm\s*\{\s*grid-column:\s*auto\s*!important/s);
  assert.match(css, /#clockSelfieDialog\.clock-selfie-dialog\[open\][^}]*env\(safe-area-inset-top/s);
  assert.match(scripts, /video\.hidden\s*=\s*true/);
  assert.match(scripts, /canvas\.hidden\s*=\s*false/);
  assert.match(scripts, /isClockCanvasSolidBlack_/);
});

test("modais iniciais nunca empilham, respeitam adiamento persistente em localStorage e corrigem visual mobile", async () => {
  const scripts = await readFile(new URL("../src/legacy/Scripts.html", import.meta.url), "utf8");
  const styles = await readFile(new URL("../src/legacy/Styles.html", import.meta.url), "utf8");
  const css = await readFile(new URL("../src/cozinhaflow.css", import.meta.url), "utf8");

  assert.match(scripts, /function hasOpenDialog_\(\)/);
  assert.match(scripts, /!getPrivacyPolicyAck_\(\)\s*&&\s*!hasOpenDialog_\(\)/);
  assert.match(scripts, /gf_privacy_policy_snoozed_until_/);
  assert.match(scripts, /gf_operational_notice_dismissed_/);
  assert.match(styles, /#privacyPolicyDialog::before\s*\{\s*display:\s*none\s*!important;/);
  assert.match(styles, /#privacyPolicyDialogFooter\s*\{[^}]*flex-direction:\s*column\s*!important/s);
  assert.match(css, /#operationalNoticeDialog\.operational-notice-modal\[open\],[\s\S]*env\(safe-area-inset-top/);
});
