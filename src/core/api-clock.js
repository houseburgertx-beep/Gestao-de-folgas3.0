import { runtime } from "./runtime.js";
import {
  asBoolean,
  assert,
  csvDataUrl,
  minutesBetween,
  minutesText,
  monthIso,
  nowIso,
  todayIso,
  uuid,
  sha256Hex,
} from "./utils.js";
import {
  audit,
  createNotification,
  dropClientToken,
  isAdmin,
  requireAdmin,
  requireManager,
  scopeRecord,
  success,
} from "./api-base.js";
import { SELFIE_DRIVE_UPLOAD_ENDPOINT } from "../selfie-drive-config.js";
import { clockAttemptStore, completeClockAttempt, discardClockDraft, validateClockSelfie, withClockPunchLock } from "./clock-punch-recovery.js";
import { assertClockRequestActive, withClockDeadline } from "./clock-request.js";
import { checkClockGeofence, chooseClockStoreLocation, clockLocationError, coordinateNumber, validStoreCoordinates } from "./clock-geofence.js";
import { fixedOffDaysForDate, fixedOffEntryForDate } from "./reminder-policy.js";

const clockTypes = [
  "ENTRADA",
  "SAIDA_INTERVALO",
  "RETORNO_INTERVALO",
  "SEM_DESCANSO",
  "SAIDA_FINAL",
];

const clockJustificationTypes = [
  "Atestado",
  "Folga trocada",
  "Dia concedido",
  "Outros",
];

const selfieDriveEndpoint = () => {
  const endpoint = String(SELFIE_DRIVE_UPLOAD_ENDPOINT || "").trim();
  assert(
    /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(
      endpoint,
    ),
    "O envio seguro das selfies ao Google Drive ainda não foi configurado.",
  );
  return endpoint;
};

let selfieWarmup;
let selfieWarmedAt = 0;
const warmSelfieDriveService = () => {
  if (selfieWarmup && Date.now() - selfieWarmedAt < 45000) return selfieWarmup;
  selfieWarmedAt = Date.now();
  selfieWarmup = withClockDeadline((signal) => fetch(selfieDriveEndpoint(), {
    method: "GET", mode: "no-cors", cache: "no-store", credentials: "omit", signal,
  }), 7000).catch(() => {});
  return selfieWarmup;
};

const assertClockUser = (uid) => {
  if (!uid || runtime.auth?.currentUser?.uid !== uid) {
    const error = new Error("A conta conectada mudou. Entre novamente antes de recuperar o ponto.");
    error.code = "clock/session-changed";
    error.retryable = false;
    throw error;
  }
};

export async function loadPrivateDriveImage(fileId) {
  assert(/^[A-Za-z0-9_-]{10,160}$/.test(String(fileId || "")), "Identificador de foto inválido.");
  await runtime.requireProfile();
  const user = runtime.auth?.currentUser;
  assert(user?.uid, "Sua sessão expirou. Entre novamente.");
  return withClockDeadline(async (signal) => {
    const idToken = await user.getIdToken();
    assertClockRequestActive(signal);
    assertClockUser(user.uid);
    const response = await fetch(selfieDriveEndpoint(), {
      method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" },
      credentials: "omit", cache: "no-store", redirect: "follow", signal,
      body: JSON.stringify({ action: "readPrivateImage", fileId, idToken }),
    });
    const result = await response.json();
    assertClockRequestActive(signal);
    assertClockUser(user.uid);
    assert(response.ok && result?.ok && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=\s]+$/.test(result.dataUrl),
      result?.error || "Não foi possível abrir a foto protegida.");
    return result.dataUrl;
  }, 20000, "O serviço de fotos demorou para responder. Tente abrir a foto novamente.");
}

export const uploadClockSelfieToDrive = async ({ selfieDataUrl, requestId, day, type }) => {
  const selfie = validateClockSelfie(selfieDataUrl);
  const user = runtime.auth?.currentUser;
  assert(user?.uid, "Sua sessão expirou. Entre novamente.");
  let refreshToken = false;
  const performUpload = (timeoutMs) => withClockDeadline(async (signal) => {
    assertClockUser(user.uid);
    const idToken = await user.getIdToken(refreshToken);
    assertClockRequestActive(signal);
    assertClockUser(user.uid);
    assert(idToken, "Não foi possível validar sua sessão. Entre novamente.");
    const response = await fetch(selfieDriveEndpoint(), {
      method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" },
      redirect: "follow", credentials: "omit", cache: "no-store", signal,
      body: JSON.stringify({ action: "uploadClockSelfie", idToken, requestId, day, clockType: type, selfieDataUrl: selfie }),
    });
    let result;
    try {
      result = JSON.parse(await response.text());
    } catch (_) {
      const error = new Error("O Google Drive devolveu uma resposta inválida. A foto permanece neste aparelho para nova tentativa.");
      error.retryable = [408, 429].includes(response.status) || response.status >= 500 || response.ok;
      throw error;
    }
    assertClockRequestActive(signal);
    assertClockUser(user.uid);
    if (!response.ok || !result?.ok || typeof result.fileId !== "string" || !result.fileId.trim()) {
      const error = new Error(result?.error || "O Google Drive não confirmou o envio da selfie.");
      refreshToken = response.status === 401;
      error.retryable = refreshToken || [408, 429].includes(response.status) || response.status >= 500 || result?.retryable === true;
      throw error;
    }
    return result;
  }, timeoutMs, "O Google Drive demorou para responder. A foto permanece neste aparelho para nova tentativa.");

  let result;
  try {
    result = await performUpload(20000);
  } catch (firstError) {
    if (firstError.retryable === false) throw firstError;
    assertClockUser(user.uid);
    try {
      result = await performUpload(25000);
    } catch (secondError) {
      if (secondError.retryable === false || secondError.code === "clock/request-timeout") throw secondError;
      const failure = new Error("Não foi possível enviar a selfie ao Google Drive. Verifique a internet e tente novamente.");
      failure.retryable = true;
      throw failure;
    }
  }
  assertClockUser(user.uid);
  return {
    fileId: result.fileId.trim(), fileUrl: String(result.fileUrl || ""),
    fileName: String(result.fileName || ""), uploadedAt: String(result.uploadedAt || nowIso()),
  };
};

function assertClockRecordRuleReady(record, profile, loc) {
  const adminProfile = isAdmin(profile);
  const requestId = String(record?.RequestID || "").trim();
  assert(
    requestId && requestId === String(record?.RegistroPontoID || "").trim(),
    "Identificador da marcação inválido. Atualize a tela e tente novamente.",
  );
  assert(
    record?.Status === "Válido" &&
      record?.SelfieStorage === "Google Drive" &&
      clockTypes.includes(record?.TipoMarcacao),
    "Os dados da marcação estão incompletos. Atualize o ponto e tente novamente.",
  );
  assert(
    /^\d{4}-\d{2}-\d{2}$/.test(String(record?.Data || "")) &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(String(record?.DataHora || "")),
    "Data ou horário da marcação em formato inválido. Atualize a página e tente novamente.",
  );
  if (!adminProfile) {
    assert(
      record.FuncionarioID === profile.FuncionarioID && record.LojaID === profile.LojaID,
      "O vínculo do funcionário ou da loja no acesso difere do cadastro. Entre novamente ou peça à gerência para conferir seu perfil.",
    );
  }
  const lat = record?.Latitude;
  const lng = record?.Longitude;
  const acc = record?.PrecisaoMetros;
  if (
    typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90 ||
    typeof lng !== "number" || !Number.isFinite(lng) || lng < -180 || lng > 180 ||
    typeof acc !== "number" || !Number.isFinite(acc) || acc < 0
  ) {
    throw clockLocationError("clock/location-invalid", "Coordenadas inválidas para gravação no servidor. Atualize o GPS e tente novamente.");
  }
  // Espelha exatamente database.rules.json antes de enviar qualquer foto ao Google Drive:
  // evita foto órfã no Drive quando a precisão > 350m depende de campos estritamente numéricos no RTDB.
  if (acc > 350 && !adminProfile) {
    const isCoarse = acc <= 5000 && record?.LocalizacaoValidacao === "coarse-contained";
    const locNumeric =
      loc &&
      typeof loc.Latitude === "number" && Number.isFinite(loc.Latitude) &&
      typeof loc.Longitude === "number" && Number.isFinite(loc.Longitude) &&
      typeof loc.RaioMetros === "number" && Number.isFinite(loc.RaioMetros) &&
      loc.RaioMetros >= acc;
    const originValid =
      (record?.LocalizacaoOrigem === "LocaisPonto" &&
        typeof record?.LocalPontoID === "string" &&
        record.LocalPontoID.length > 0 &&
        loc?.Ativo === true &&
        loc?.LojaID === record.LojaID) ||
      (record?.LocalizacaoOrigem === "Lojas" &&
        loc?.Ativo !== false &&
        loc?.LojaID === record.LojaID);
    if (!isCoarse || !locNumeric || !originValid) {
      throw clockLocationError(
        "clock/location-imprecise",
        `Sinal de localização muito impreciso (±${Math.ceil(acc)} m) para confirmação segura. Ative o Wi-Fi ou aproxime-se de uma área aberta e tente novamente.`,
      );
    }
  }
}

async function persistClockAttempt(ownerUid, attempt) {
  assertClockUser(ownerUid);
  // Preserve the validated capture before the first server read. A network loss
  // during preflight must remain recoverable even without the UI draft wrapper.
  const reserved = await clockAttemptStore.reserve(ownerUid, attempt);
  assert(reserved.employeeId === attempt.employeeId && String(reserved.record?.LojaID) === String(attempt.record?.LojaID),
    "Tentativa de ponto vinculada a outro funcionário ou unidade.");
  attempt = reserved;
  // Resolve an ambiguous prior write before touching Drive or retrying Firebase.
  const { data: existing, etag } = await runtime.requestServerRecord("RegistrosPonto", attempt.requestId);
  assertClockUser(ownerUid);
  const matches = (row) => row?.RequestID === attempt.requestId && row?.RegistroPontoID === attempt.requestId &&
    String(row.FuncionarioID) === attempt.employeeId && String(row.LojaID) === String(attempt.record.LojaID);
  if (existing !== null) {
    assert(matches(existing), "Identificador de ponto já utilizado.");
    await clockAttemptStore.remove(ownerUid, attempt.requestId).catch(() => {});
    return existing;
  }
  const saved = await completeClockAttempt({
    uid: ownerUid,
    attempt,
    upload: (pending) => { assertClockUser(ownerUid); return uploadClockSelfieToDrive(pending); },
    save: async (pending) => {
      assertClockUser(ownerUid);
      const selfie = pending.selfie;
      const record = {
        ...pending.record,
        SelfieDriveFileID: selfie.fileId,
        SelfieDriveURL: selfie.fileUrl,
        SelfieDriveFileName: selfie.fileName,
        SelfieDriveUploadedAt: selfie.uploadedAt,
        SelfieSincronizada: true,
      };
      try {
        return await runtime.createClockRecord(record, { expectedAbsentEtag: etag, ownerUid });
      } catch (error) {
        const confirmed = await runtime.getByIdFromServer("RegistrosPonto", pending.requestId).catch(() => null);
        assertClockUser(ownerUid);
        if (matches(confirmed)) return confirmed;
        // Se a falha no PUT foi transitória (oscilação de 4G, timeout ou ETag vencido após upload no Drive)
        // e o registro ainda não existe no servidor, tenta uma confirmação adicional com ETag novo.
        const isTransient =
          error?.code !== "database/permission-denied" &&
          !/conta conectada mudou|outro registro|Identificação/i.test(String(error?.message || ""));
        if (confirmed === null && isTransient) {
          try {
            return await runtime.createClockRecord(record, { ownerUid });
          } catch (retryError) {
            const retryConfirmed = await runtime.getByIdFromServer("RegistrosPonto", pending.requestId).catch(() => null);
            assertClockUser(ownerUid);
            if (matches(retryConfirmed)) return retryConfirmed;
            throw retryError;
          }
        }
        throw error;
      }
    },
  });
  assertClockUser(ownerUid);
  runtime.invalidateTableCache?.("RegistrosPonto");
  void audit("Registrar ponto", "Ponto", saved.RegistroPontoID, { after: saved }).catch((error) =>
    console.warn("Auditoria do ponto:", error?.message || error));
  // Notifications are secondary; they never hold up the punch confirmation.
  if (["ENTRADA", "SAIDA_FINAL", "SAIDA_INTERVALO", "RETORNO_INTERVALO"].includes(saved.TipoMarcacao)) {
    void runtime.getById("Funcionarios", saved.FuncionarioID).then((employee) =>
      runtime.invoke?.("sendTimeClockMotivationWhatsApp", [{ employee, punch: saved, type: saved.TipoMarcacao }])
    ).catch(() => {});
  }
  return saved;
}

const readClockLocations = (storeId) => withClockDeadline(
  () => runtime.listWhere("LocaisPonto", "LojaID", storeId), 12000,
  "Não foi possível carregar o local do ponto. Verifique a conexão e tente novamente."
).then((locations) => ({ locations }), (error) => ({ locations: [], error }));

async function resolveClockStoreLocation(employee, profile, initial) {
  const storeId = String(employee.LojaID || profile.LojaID || "").trim();
  // An outdated access record must never select the old unit's coordinates.
  const changedStore = storeId !== String(profile.LojaID || "").trim();
  if (changedStore) throw clockLocationError("clock/location-access", "A loja do seu acesso está diferente do cadastro do funcionário. Entre novamente; se continuar, peça à gerência para corrigir o vínculo da unidade.");
  const result = initial;
  const configured = chooseClockStoreLocation(result.locations, storeId);
  if (configured) return { ...configured, LocalizacaoOrigem: "LocaisPonto" };
  // Use only the unit's official stored coordinates as the legacy fallback.
  // Never use the caller's location or another unit to invent a store centre.
  const store = await runtime.getById("Lojas", storeId).catch(() => null);
  if (store && store.Ativo !== false && validStoreCoordinates(store) && !result.error) {
    return { LocalPontoID: `store-loc-${storeId}`, LojaID: storeId,
      NomeLoja: store.NomeLoja || store.Nome || "Loja", Latitude: store.Latitude, Longitude: store.Longitude,
      RaioMetros: store.RaioMetros ?? 150, Ativo: true, LocalizacaoOrigem: "Lojas" };
  }
  if (result.error) {
    const denied = /permission[-_ ]?denied|acesso|permiss/i.test(String(result.error.code || "") + " " + String(result.error.message || ""));
    throw clockLocationError(denied ? "clock/location-access" : "clock/location-unavailable", denied
      ? "Não foi possível consultar o local da unidade vinculada ao funcionário. Solicite à gerência que confira o vínculo da loja."
      : "Não foi possível carregar o local do ponto. Verifique a conexão e tente novamente.");
  }
  throw clockLocationError("clock/location-config", "A unidade está sem coordenadas válidas para o ponto. Solicite à gerência que confira o local da loja.");
}

const timeValue = (dateTime) => {
  const date = new Date(dateTime);
  return Number.isFinite(date.getTime())
    ? date.toLocaleTimeString("pt-BR", {
        timeZone: "America/Bahia",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
};

const extractScheduleTime = (val) => {
  if (!val) return "";
  const s = String(val).trim();
  const hhmm = s.match(/^(\d{1,2}):(\d{2})/);
  if (hhmm) return `${hhmm[1].padStart(2, "0")}:${hhmm[2]}`;
  const embedded = s.match(/[T\s](\d{1,2}):(\d{2})/);
  if (embedded) return `${embedded[1].padStart(2, "0")}:${embedded[2]}`;
  const tv = timeValue(s);
  if (tv) return tv;
  return s.slice(0, 5);
};

const calculateSuggestedExit = (sched, entryTimeOrDateTime) => {
  const schedExit = extractScheduleTime(sched?.HoraSaida);
  if (schedExit && /^([01]\d|2[0-3]):[0-5]\d$/.test(schedExit)) {
    return schedExit;
  }
  if (entryTimeOrDateTime) {
    const directMatch = String(entryTimeOrDateTime).match(/^(\d{1,2}):(\d{2})/);
    const tv = directMatch
      ? `${directMatch[1].padStart(2, "0")}:${directMatch[2]}`
      : timeValue(entryTimeOrDateTime);
    const m = String(tv || "").match(/^(\d{1,2}):(\d{2})/);
    if (m) {
      const entryMins = Number(m[1]) * 60 + Number(m[2]);
      const dailyMinutes =
        Number(sched?.CargaDiariaMinutos || 480) +
        Number(sched?.DuracaoIntervaloMinutos || 60);
      const exitMins = (entryMins + dailyMinutes) % 1440;
      const h = Math.floor(exitMins / 60);
      const min = exitMins % 60;
      return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
    }
  }
  return "23:00";
};

const formatScheduleTime = (schedule) => {
  if (!schedule?.HoraEntrada || !schedule?.HoraSaida) return "";
  const fmt = (val) => {
    const s = String(val || "");
    // Already "HH:MM" or "HH:MM:SS"
    const hhmm = s.match(/^(\d{1,2}:\d{2})/);
    if (hhmm) return hhmm[1];
    // ISO timestamp like "1899-12-31T18:34:00"
    const tv = timeValue(s);
    if (tv) return tv;
    return s.slice(0, 5);
  };
  const entry = fmt(schedule.HoraEntrada);
  const exit = fmt(schedule.HoraSaida);
  return entry && exit ? `${entry} às ${exit}` : "";
};

const isClosedMirrorMonth = (month, currentDate = todayIso()) => {
  const m = String(month || "").trim();
  const refMonth =
    currentDate instanceof Date
      ? monthIso(currentDate)
      : String(currentDate || todayIso()).slice(0, 7);
  return /^\d{4}-\d{2}$/.test(m) && /^\d{4}-\d{2}$/.test(refMonth) && m < refMonth;
};

const isEligibleMirrorEmployee = (employee) => {
  if (!employee || typeof employee !== "object") return false;
  const empId = String(employee.FuncionarioID || employee.id || "").trim();
  if (!empId || empId === "func_gleuce_demo") return false;
  const storeId = String(employee.LojaID || "").trim();
  const storeName = String(employee.NomeLoja || "").trim();
  if (/loja_modelo_zerada|minha empresa/i.test(`${storeId} ${storeName}`)) {
    return false;
  }
  const name = String(employee.Nome || "").trim();
  if (/^(teste|eu|administrador inicial)$/i.test(name)) {
    return false;
  }
  return true;
};

const normalizedDateKey = (value) => {
  const text = String(value || "");
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : text;
};

const normalizedWeekday = (value) =>
  String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

export const isFixedOffForDate = (
  employee,
  dateKey,
  timeOffRecords = [],
) => {
  if (
    !employee ||
    !/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ""))
  ) {
    return false;
  }
  const weekday = [
    "domingo",
    "segunda",
    "terça",
    "quarta",
    "quinta",
    "sexta",
    "sábado",
  ][new Date(`${dateKey}T12:00:00`).getDay()];
  const recurring = fixedOffDaysForDate(employee, dateKey)
    .some((day) =>
      normalizedWeekday(day).startsWith(
        normalizedWeekday(weekday).slice(0, 5),
      ),
    );
  if (!recurring) return false;
  return !isFixedOffReplacedOnDate(employee, dateKey, timeOffRecords);
};

const isFixedOffReplacedOnDate = (employee, dateKey, timeOffRecords = []) => {
  if (!employee || !dateKey) return false;
  const target = normalizedDateKey(dateKey);
  if (!target) return false;
  return (timeOffRecords || []).some(
    (item) =>
      String(item.FuncionarioID || "") ===
        String(employee.FuncionarioID || "") &&
      ["Aprovada", "Concluída"].includes(item.Status) &&
      normalizedDateKey(item.FolgaFixaSubstituidaData) === target,
  );
};

const firstPunchDatesByEmployee = (records = []) => {
  const starts = new Map();
  records
    .filter(
      (item) =>
        item.FuncionarioID &&
        item.Status !== "Substituído" &&
        item.TipoMarcacao === "ENTRADA" &&
        /^\d{4}-\d{2}-\d{2}$/.test(
          normalizedDateKey(item.Data || item.DataHora),
        ),
    )
    .forEach((item) => {
      const employeeId = String(item.FuncionarioID);
      const date = normalizedDateKey(item.Data || item.DataHora);
      const current = starts.get(employeeId);
      if (!current || date < current) starts.set(employeeId, date);
    });
  return starts;
};

const workdayIndexes = (schedule) =>
  String(schedule?.DiasTrabalho || "1,2,3,4,5")
    .split(/[,;|\s]+/)
    .map(Number)
    .filter((value) => Number.isInteger(value) && value >= 0 && value <= 7)
    .map((value) => (value === 7 ? 0 : value));

const fixedOffWeekdayIndexes = (employee, dateKey = "") => {
  const names = [
    "domingo",
    "segunda",
    "terca",
    "quarta",
    "quinta",
    "sexta",
    "sabado",
  ];
  return fixedOffDaysForDate(employee, dateKey)
    .map((day) => {
      const norm = normalizedWeekday(day);
      return names.findIndex((name) => norm.startsWith(name.slice(0, 4)));
    })
    .filter((idx) => idx >= 0);
};

const isScheduledWorkday = (
  schedule,
  employee,
  weekday,
  dateKey = "",
  timeOffRecords = [],
) => {
  if (!schedule) return false;
  if (dateKey && isFixedOffReplacedOnDate(employee, dateKey, timeOffRecords)) {
    return true;
  }
  const fixedIndexes = fixedOffWeekdayIndexes(employee, dateKey);
  if (fixedIndexes.length > 0) {
    return !fixedIndexes.includes(weekday);
  }
  const historyEntry = dateKey ? fixedOffEntryForDate(employee, dateKey) : null;
  if (historyEntry?.diasTrabalho) {
    return workdayIndexes({ DiasTrabalho: historyEntry.diasTrabalho }).includes(
      weekday,
    );
  }
  return workdayIndexes(schedule).includes(weekday);
};

const defaultScheduleFor = (employeeId, storeId = "", email = "") => ({
  JornadaPontoID: `default-${String(employeeId || "padrao")}`,
  FuncionarioID: employeeId,
  EmailFuncionario: email,
  LojaID: storeId,
  TipoJornada: "Padrão",
  CargaDiariaMinutos: 480,
  CargaSemanalMinutos: 2400,
  HoraEntrada: "08:00",
  HoraSaidaIntervalo: "12:00",
  HoraRetornoIntervalo: "13:00",
  HoraSaida: "17:00",
  DuracaoIntervaloMinutos: 60,
  DiasTrabalho: "0,1,2,3,4,5,6",
  ToleranciaMinutos: 15,
  BancoHorasAtivo: true,
  Ativa: true,
  VigenteDe: "2020-01-01",
  VigenteAte: "",
});

const scheduleFor = (schedules, employeeId, dateKey = todayIso()) => {
  const normId = String(employeeId ?? "").trim();
  const candidates = (schedules || [])
    .filter(
      (item) =>
        String(item.FuncionarioID ?? "").trim() === normId &&
        asBoolean(item.Ativa) &&
        (!item.VigenteDe || normalizedDateKey(item.VigenteDe) <= dateKey) &&
        (!item.VigenteAte || normalizedDateKey(item.VigenteAte) >= dateKey),
    )
    .sort((a, b) =>
      String(b.VigenteDe || "").localeCompare(String(a.VigenteDe || "")),
    );
  return candidates[0] || null;
};

const sequenceFor = (schedule) =>
  Number(schedule?.DuracaoIntervaloMinutos || 0) > 0
    ? ["ENTRADA", "SAIDA_INTERVALO", "RETORNO_INTERVALO", "SAIDA_FINAL"]
    : ["ENTRADA", "SAIDA_FINAL"];

const dateTimeNumber = (value) => {
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
};

const compareRecordsByDateTime = (a, b) =>
  dateTimeNumber(a?.DataHora) - dateTimeNumber(b?.DataHora);

const nextClockAction = (records, schedule) => {
  const types = records
    .filter((item) => item.Status !== "Substituído")
    .sort(compareRecordsByDateTime)
    .map((item) => item.TipoMarcacao);
  if (types.includes("SAIDA_FINAL")) return "";
  if (types.includes("SEM_DESCANSO")) return "SAIDA_FINAL";
  return sequenceFor(schedule).find((type) => !types.includes(type)) || "";
};

const previousDateKey = (dateKey) => {
  const date = new Date(`${dateKey}T12:00:00`);
  date.setDate(date.getDate() - 1);
  return todayIso(date);
};

const operationalDayFor = (
  records,
  schedules,
  employeeId,
  now = new Date(),
) => {
  const currentDay = todayIso(now);
  const previousDay = previousDateKey(currentDay);
  const normId = String(employeeId ?? "").trim();
  const previousRecords = (records || [])
    .filter(
      (item) =>
        String(item.FuncionarioID ?? "").trim() === normId &&
        normalizedDateKey(item.Data) === previousDay &&
        item.Status !== "Substituído",
    )
    .sort(compareRecordsByDateTime);
  const hasOpenShift =
    previousRecords.some((item) => item.TipoMarcacao === "ENTRADA") &&
    !previousRecords.some((item) => item.TipoMarcacao === "SAIDA_FINAL");
  if (!hasOpenShift) return currentDay;

  const lastTimestamp = Math.max(
    ...previousRecords.map((item) => new Date(item.DataHora).getTime()),
  );
  const withinSameShift =
    Number.isFinite(lastTimestamp) &&
    now.getTime() - lastTimestamp >= 0 &&
    now.getTime() - lastTimestamp <= 18 * 60 * 60 * 1000;
  return withinSameShift &&
    (scheduleFor(schedules, employeeId, previousDay) || defaultScheduleFor(employeeId))
    ? previousDay
    : currentDay;
};

const nextClockActionAfterSave = (records, schedules, employeeId, saved, now = new Date()) => {
  const merged = [...records.filter((row) => row.RegistroPontoID !== saved.RegistroPontoID), saved];
  const currentDay = operationalDayFor(merged, schedules, employeeId, now);
  const currentSchedule = scheduleFor(schedules, employeeId, currentDay) || defaultScheduleFor(employeeId);
  const currentRecords = merged.filter((row) => String(row.FuncionarioID) === String(employeeId) && normalizedDateKey(row.Data) === currentDay);
  return nextClockAction(currentRecords, currentSchedule);
};

const exactMinutesBetween = (start, end) => {
  const first = new Date(start).getTime();
  const last = new Date(end).getTime();
  return Number.isFinite(first) && Number.isFinite(last)
    ? Math.max(0, (last - first) / 60000)
    : 0;
};

const clockMinutes = (value) => {
  const text = String(value || "");
  const plain = text.match(/^(\d{1,2}):(\d{2})/);
  if (plain) return Number(plain[1]) * 60 + Number(plain[2]);
  const embedded = text.match(/[T\s](\d{1,2}):(\d{2})(?::\d{2})?/);
  if (embedded) return Number(embedded[1]) * 60 + Number(embedded[2]);
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.getUTCHours() * 60 + date.getUTCMinutes()
    : null;
};

const scheduleExpectedMinutes = (schedule) => {
  const start = clockMinutes(schedule?.HoraEntrada);
  const firstExit = clockMinutes(schedule?.HoraSaidaIntervalo);
  const secondEntry = clockMinutes(schedule?.HoraRetornoIntervalo);
  const end = clockMinutes(schedule?.HoraSaida);
  if (
    asBoolean(schedule?.HorarioFlexivelDoisTurnos) &&
    start !== null &&
    firstExit !== null &&
    secondEntry !== null &&
    end !== null
  ) {
    const firstPeriod = (firstExit - start + 24 * 60) % (24 * 60);
    const secondPeriod = (end - secondEntry + 24 * 60) % (24 * 60);
    if (firstPeriod > 0 && secondPeriod > 0) return firstPeriod + secondPeriod;
  }
  if (start !== null && end !== null) {
    const gross = (end - start + 24 * 60) % (24 * 60);
    const net = gross - Number(schedule?.DuracaoIntervaloMinutos || 0);
    if (net > 0) return net;
  }
  return Number(schedule?.CargaDiariaMinutos || 0);
};

const balanceDays = (days) =>
  days.filter(
    (item) =>
      (!item.folga || item.trabalhou) &&
      (!item.folgaFixa || item.trabalhou) &&
      !item.justificado &&
      !item.saldoPendente,
  );

const MAX_DAILY_WORK_MINUTES = 12 * 60;

const getLocalTimeParts = (dateTime) => {
  if (!dateTime) return null;
  const d = new Date(dateTime);
  if (!Number.isFinite(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bahia",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const h = Number(parts.find((p) => p.type === "hour")?.value);
  const m = Number(parts.find((p) => p.type === "minute")?.value);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return { hour: h % 24, minute: m, totalMinutes: (h % 24) * 60 + m };
};

const midnightDiffMinutes = (dateTime, shiftDate) => {
  if (!dateTime) return null;
  const d = new Date(dateTime);
  if (!Number.isFinite(d.getTime())) return null;

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bahia",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);

  const getP = (type) => parts.find((p) => p.type === type)?.value;
  const exitYear = Number(getP("year"));
  const exitMonth = Number(getP("month"));
  const exitDay = Number(getP("day"));
  const exitHour = Number(getP("hour")) % 24;
  const exitMinute = Number(getP("minute"));

  if (!Number.isFinite(exitYear) || !Number.isFinite(exitHour)) return null;

  let sY = exitYear;
  let sM = exitMonth;
  let sD = exitDay;

  if (shiftDate && /^\d{4}-\d{2}-\d{2}$/.test(String(shiftDate))) {
    [sY, sM, sD] = String(shiftDate).split("-").map(Number);
  } else if (exitHour < 12) {
    const prev = new Date(Date.UTC(exitYear, exitMonth - 1, exitDay - 1));
    sY = prev.getUTCFullYear();
    sM = prev.getUTCMonth() + 1;
    sD = prev.getUTCDate();
  }

  const nextDayUtc = Date.UTC(sY, sM - 1, sD + 1);
  const exitDayUtc = Date.UTC(exitYear, exitMonth - 1, exitDay);
  const daysDiff = Math.round((exitDayUtc - nextDayUtc) / (24 * 3600 * 1000));

  return daysDiff * 1440 + exitHour * 60 + exitMinute;
};

const dayMetrics = (records, schedule, options = {}) => {
  const ordered = records
    .filter((item) => item.Status !== "Substituído")
    .sort(compareRecordsByDateTime);
  const scheduledBreak = Math.max(
    0,
    Number(schedule?.DuracaoIntervaloMinutos || 0),
  );
  const shifts = [];
  let openShift = null;
  let unmatchedEntry = false;

  ordered.forEach((record) => {
    if (record.TipoMarcacao === "ENTRADA") {
      if (openShift) unmatchedEntry = true;
      openShift = { entry: record, records: [] };
      return;
    }
    if (!openShift) return;
    if (record.TipoMarcacao === "SAIDA_FINAL") {
      shifts.push({ ...openShift, exit: record });
      openShift = null;
      return;
    }
    openShift.records.push(record);
  });

  const rawWorked = shifts.reduce((total, shift) => {
    const breakOut = shift.records.find(
      (item) => item.TipoMarcacao === "SAIDA_INTERVALO",
    );
    const breakIn = breakOut
      ? shift.records.find(
          (item) =>
            item.TipoMarcacao === "RETORNO_INTERVALO" &&
            dateTimeNumber(item.DataHora) >= dateTimeNumber(breakOut.DataHora),
        )
      : null;
    const breakMinutes = breakOut
      ? breakIn
        ? exactMinutesBetween(breakOut.DataHora, breakIn.DataHora)
        : scheduledBreak
      : 0;
    return (
      total +
      Math.max(
        0,
        exactMinutesBetween(shift.entry.DataHora, shift.exit.DataHora) -
          breakMinutes,
      )
    );
  }, 0);

  const entry = shifts[0]?.entry || openShift?.entry || null;
  const exit = shifts[shifts.length - 1]?.exit || null;
  const displayRecords = shifts.flatMap((shift) => shift.records);
  if (openShift) displayRecords.push(...openShift.records);
  const breakOut = displayRecords.find(
    (item) => item.TipoMarcacao === "SAIDA_INTERVALO",
  );
  const breakIn = displayRecords.find(
    (item) => item.TipoMarcacao === "RETORNO_INTERVALO",
  );
  const noBreak = displayRecords.find(
    (item) => item.TipoMarcacao === "SEM_DESCANSO",
  );
  const requiresMiddlePunches =
    Number(schedule?.DuracaoIntervaloMinutos || 0) > 0 ||
    asBoolean(schedule?.HorarioFlexivelDoisTurnos);
  const middlePunchesComplete =
    !requiresMiddlePunches || Boolean(noBreak) || Boolean(breakOut && breakIn);
  const reviewRequired = rawWorked > MAX_DAILY_WORK_MINUTES;
  const worked = Math.min(rawWorked, MAX_DAILY_WORK_MINUTES);
  const expected =
    options.expectedMinutes === undefined
      ? scheduleExpectedMinutes(schedule)
      : Math.max(0, Number(options.expectedMinutes || 0));
  let rawBalance = worked - expected;
  const tolerance = Math.max(0, Number(schedule?.ToleranciaMinutos || 0));
  let balance = Math.abs(rawBalance) <= tolerance ? 0 : rawBalance;

  const isSplitShift = asBoolean(schedule?.HorarioFlexivelDoisTurnos);
  const exitSchedMinutes = clockMinutes(schedule?.HoraSaida);
  const isMidnightClosing =
    !isSplitShift &&
    Boolean(schedule?.HoraSaida) &&
    (exitSchedMinutes === 0 || exitSchedMinutes >= 23 * 60 + 40);

  if (isMidnightClosing && expected > 0 && exit && entry) {
    const shiftDate = options.dateKey || exit.Data || entry.Data || "";
    const exitDiff = midnightDiffMinutes(exit.DataHora, shiftDate);
    if (exitDiff !== null) {
      let entryDeficit = 0;
      const startMinutes = clockMinutes(schedule?.HoraEntrada);
      if (startMinutes !== null) {
        const entryParts = getLocalTimeParts(entry.DataHora);
        if (entryParts && entryParts.totalMinutes > startMinutes) {
          const rawDeficit = entryParts.totalMinutes - startMinutes;
          entryDeficit = rawDeficit <= tolerance ? 0 : rawDeficit;
        }
      }

      let totalActualBreak = 0;
      shifts.forEach((shift) => {
        const bOut = shift.records.find((item) => item.TipoMarcacao === "SAIDA_INTERVALO");
        const bIn = bOut
          ? shift.records.find(
              (item) =>
                item.TipoMarcacao === "RETORNO_INTERVALO" &&
                dateTimeNumber(item.DataHora) >= dateTimeNumber(bOut.DataHora),
            )
          : null;
        if (bOut && bIn) {
          totalActualBreak += exactMinutesBetween(bOut.DataHora, bIn.DataHora);
        } else if (bOut && !bIn) {
          totalActualBreak += scheduledBreak;
        }
      });
      const breakExcess = Math.max(0, totalActualBreak - scheduledBreak);
      const breakSuppressed = Math.max(0, scheduledBreak - totalActualBreak);
      const exitContrib = exitDiff > 0 ? exitDiff : (exitDiff >= -20 ? 0 : exitDiff);
      rawBalance = exitContrib - entryDeficit - breakExcess + breakSuppressed;
      balance = Math.abs(rawBalance) <= tolerance ? 0 : rawBalance;
    }
  }
  return {
    entrada: entry ? timeValue(entry.DataHora) : "",
    saidaIntervalo: breakOut ? timeValue(breakOut.DataHora) : noBreak ? "Sem descanso" : "",
    retornoIntervalo: breakIn ? timeValue(breakIn.DataHora) : "",
    saida: exit ? timeValue(exit.DataHora) : "",
    worked,
    rawWorked,
    expected,
    rawBalance,
    tolerance,
    balance,
    hasPunches: ordered.length > 0,
    complete:
      shifts.length > 0 &&
      !openShift &&
      !unmatchedEntry &&
      middlePunchesComplete,
    reviewRequired,
    openShift: Boolean(openShift),
    unmatchedEntry: Boolean(unmatchedEntry),
    requiresMiddlePunches,
    middlePunchesComplete,
    semDescanso: Boolean(noBreak),
  };
};

const pendingPunchLabels = {
  ENTRADA: "Entrada",
  SAIDA_INTERVALO: "Saída intervalo",
  RETORNO_INTERVALO: "Retorno intervalo",
  SEM_DESCANSO: "Sem descanso",
  SAIDA_FINAL: "Saída final",
};

const addMinutesToClockTime = (hhmm, deltaMinutes) => {
  const match = String(hhmm || "").match(/^(\d{1,2}):(\d{2})/);
  if (!match) return "";
  const base = Number(match[1]) * 60 + Number(match[2]);
  const total = ((base + Number(deltaMinutes || 0)) % 1440 + 1440) % 1440;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
};

const describePendingDay = (
  dateKey,
  metrics,
  rows = [],
  schedule = null,
  currentDate = todayIso(),
) => {
  const date = normalizedDateKey(dateKey);
  const dataBR = /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? date.split("-").reverse().join("/")
    : date;
  const orderedRows = (rows || [])
    .filter((item) => item && item.Status !== "Substituído")
    .sort(compareRecordsByDateTime);
  const batidas = orderedRows.map((row) => ({
    id: String(row.RegistroPontoID || ""),
    tipo: String(row.TipoMarcacao || ""),
    label: pendingPunchLabels[row.TipoMarcacao] || String(row.TipoMarcacao || "Batida"),
    hora: timeValue(row.DataHora) || "",
    dataHora: String(row.DataHora || ""),
  }));
  const batidasResumo = batidas.length
    ? batidas.map((b) => (b.hora ? `${b.label} ${b.hora}` : b.label)).join(" · ")
    : "Nenhuma batida registrada";

  const entryRow = orderedRows.find((r) => r.TipoMarcacao === "ENTRADA") || null;
  const exitRow = [...orderedRows].reverse().find((r) => r.TipoMarcacao === "SAIDA_FINAL") || null;
  const breakOutRow = orderedRows.find((r) => r.TipoMarcacao === "SAIDA_INTERVALO") || null;
  const breakInRow = orderedRows.find((r) => r.TipoMarcacao === "RETORNO_INTERVALO") || null;

  const isCurrentOrFuture = String(date) >= String(currentDate);
  const hasEntry = Boolean(entryRow || metrics.entrada);
  const hasExit = Boolean(exitRow || metrics.saida);
  const hasBreakOut = Boolean(breakOutRow);
  const hasBreakIn = Boolean(breakInRow);
  const hasNoBreak = Boolean(metrics.semDescanso || orderedRows.some((r) => r.TipoMarcacao === "SEM_DESCANSO"));
  const missingMiddle = Boolean(metrics.requiresMiddlePunches && !metrics.middlePunchesComplete);
  const missingBreakReturn = hasBreakOut && !hasBreakIn && !hasNoBreak;

  const horarioSugeridoSaida = calculateSuggestedExit(
    schedule,
    entryRow?.DataHora || orderedRows[0]?.DataHora || "",
  );
  const schedEntrada = extractScheduleTime(schedule?.HoraEntrada);
  const horarioSugeridoEntrada =
    schedEntrada && /^([01]\d|2[0-3]):[0-5]\d$/.test(schedEntrada)
      ? schedEntrada
      : "17:00";
  const breakDuration = Math.max(15, Number(schedule?.DuracaoIntervaloMinutos || 60));
  const horarioSugeridoRetorno = breakOutRow
    ? addMinutesToClockTime(timeValue(breakOutRow.DataHora), breakDuration)
    : "";

  let horarioSugeridoSemDescanso = "";
  if (entryRow?.DataHora) {
    const entryMs = dateTimeNumber(entryRow.DataHora);
    const exitMs = exitRow?.DataHora ? dateTimeNumber(exitRow.DataHora) : 0;
    if (entryMs > 0 && exitMs > entryMs) {
      horarioSugeridoSemDescanso = new Date(Math.round((entryMs + exitMs) / 2)).toISOString();
    } else if (entryMs > 0) {
      horarioSugeridoSemDescanso = new Date(entryMs + 60000).toISOString();
    }
  }

  let tipo = "incompleto";
  let titulo = "Marcação incompleta";
  let motivo = "Há inconsistência nas batidas deste dia. Abra o Ponto para revisar ou justifique o dia.";
  let podeConcluirSaida = false;
  let podeInserirRetorno = false;
  let podeMarcarSemDescanso = false;
  let podeInserirEntrada = false;

  if (metrics.reviewRequired) {
    tipo = "revisao_12h";
    titulo = "Turno acima de 12h";
    motivo = `Jornada somou ${minutesText(metrics.rawWorked)} (acima do limite de 12h). Revise ou ajuste as batidas deste dia no Ponto.`;
  } else if (isCurrentOrFuture) {
    if (!metrics.hasPunches) {
      tipo = "dia_atual_sem_batida";
      titulo = "Dia em andamento";
      motivo = "Jornada de hoje ainda sem marcações. O saldo fecha automaticamente após a saída final.";
    } else {
      tipo = "dia_atual_em_aberto";
      titulo = "Turno de hoje em aberto";
      const faltando = [];
      if (missingBreakReturn) faltando.push("retorno do intervalo");
      else if (missingMiddle && !hasBreakOut) faltando.push("intervalo (ou sem descanso)");
      if (metrics.openShift || !hasExit) faltando.push("saída final");
      motivo = `Turno de hoje ainda em andamento (${faltando.length ? `aguardando ${faltando.join(" e ")}` : "aguardando conclusão"}).`;
    }
  } else if (metrics.unmatchedEntry) {
    tipo = "entrada_duplicada";
    titulo = "Entrada duplicada";
    motivo = "Existem duas batidas de entrada sem saída intermediária. Abra o Ponto para ajustar a marcação excedente.";
  } else if (!hasEntry && metrics.hasPunches) {
    tipo = "sem_entrada";
    titulo = "Faltou entrada";
    motivo = "Há batidas registradas neste dia, mas faltou a marcação de entrada.";
    podeInserirEntrada = true;
  } else if (metrics.openShift || (hasEntry && !hasExit)) {
    if (missingBreakReturn) {
      tipo = "sem_retorno_e_saida";
      titulo = "Faltou retorno do intervalo e saída final";
      motivo = "Entrada e saída de intervalo registradas; faltam o retorno do intervalo e a saída final.";
      podeInserirRetorno = true;
      podeConcluirSaida = true;
    } else if (missingMiddle) {
      tipo = "sem_saida_e_intervalo";
      titulo = "Faltou intervalo e saída final";
      motivo = "Apenas a entrada foi registrada. Conclua a saída final e informe o intervalo (ou marque sem descanso).";
      podeConcluirSaida = true;
      podeMarcarSemDescanso = true;
    } else {
      tipo = "sem_saida";
      titulo = "Faltou saída final";
      motivo = "Entrada registrada sem batida de saída final. Informe o horário de saída para fechar o dia.";
      podeConcluirSaida = true;
    }
  } else if (missingBreakReturn) {
    tipo = "sem_retorno_intervalo";
    titulo = "Faltou retorno do intervalo";
    motivo = "Entrada, saída de intervalo e saída final registradas, mas faltou o retorno do intervalo.";
    podeInserirRetorno = true;
  } else if (missingMiddle) {
    tipo = "sem_intervalo";
    titulo = "Faltou registro de intervalo";
    motivo = "Entrada e saída final registradas, mas a jornada exige registro de intervalo ou marcação de sem descanso.";
    podeMarcarSemDescanso = true;
  }

  return {
    data: date,
    dataBR,
    tipo,
    titulo,
    motivo,
    batidas,
    batidasResumo,
    entrada: metrics.entrada || "",
    saidaIntervalo: metrics.saidaIntervalo || "",
    retornoIntervalo: metrics.retornoIntervalo || "",
    saida: metrics.saida || "",
    entradaDataHora: entryRow?.DataHora || "",
    saidaIntervaloDataHora: breakOutRow?.DataHora || "",
    saidaDataHora: exitRow?.DataHora || "",
    horarioSugeridoEntrada,
    horarioSugeridoRetorno,
    horarioSugeridoSaida,
    horarioSugeridoSemDescanso,
    podeConcluirSaida,
    podeInserirRetorno,
    podeMarcarSemDescanso,
    podeInserirEntrada,
    revisaoObrigatoria: Boolean(metrics.reviewRequired),
    diaAtual: isCurrentOrFuture,
  };
};

const dayBalanceState = (dateKey, metrics, currentDate = todayIso()) => {
  const isPastDay = String(dateKey) < String(currentDate);

  // Dia de hoje ou futuro ainda não finalizado
  if (!isPastDay) {
    const pending = !metrics.complete || metrics.reviewRequired;
    return {
      pending,
      minutes: pending ? 0 : metrics.balance,
      text: pending
        ? "—"
        : (metrics.balance >= 0 ? "+" : "") + minutesText(metrics.balance),
    };
  }

  // Turno que excedeu o limite máximo (12h) e requer revisão administrativa
  if (metrics.reviewRequired) {
    return {
      pending: true,
      minutes: 0,
      text: "—",
    };
  }

  // Dia anterior completo e regular
  if (metrics.complete) {
    return {
      pending: false,
      minutes: metrics.balance,
      text: (metrics.balance >= 0 ? "+" : "") + minutesText(metrics.balance),
    };
  }

  // Dia anterior com falta (sem marcações e com jornada prevista)
  if (!metrics.hasPunches && metrics.expected > 0) {
    const missingDebit = -metrics.expected;
    return {
      pending: false,
      minutes: missingDebit,
      text: "-" + minutesText(metrics.expected),
    };
  }

  // Dia anterior com marcação incompleta (ex: registrou entrada mas esqueceu a saída)
  return {
    pending: true,
    minutes: 0,
    text: "—",
  };
};

const lastDateOfMonth = (month) => {
  const [year, monthNumber] = String(month || "")
    .split("-")
    .map(Number);
  if (!year || !monthNumber || monthNumber < 1 || monthNumber > 12) {
    return todayIso();
  }
  return todayIso(new Date(year, monthNumber, 0, 12));
};

const nextDateKey = (dateKey) => {
  const date = new Date(`${dateKey}T12:00:00`);
  date.setDate(date.getDate() + 1);
  return todayIso(date);
};

const hourBankMovementMinutes = (movement) => {
  const rawMinutes = movement?.SaldoMinutos;
  const explicitMinutes = Number(rawMinutes);
  if (
    rawMinutes !== "" &&
    rawMinutes !== undefined &&
    Number.isFinite(explicitMinutes)
  ) {
    return explicitMinutes;
  }
  const hours = Number(movement?.SaldoDia);
  return Number.isFinite(hours) ? Math.round(hours * 60) : 0;
};

const accumulatedHourBalance = ({
  employees = [],
  records = [],
  schedules = [],
  timeOff = [],
  justifications = [],
  movements = [],
  throughMonth = monthIso(),
  employeeId = "",
  currentDate = todayIso(),
} = {}) => {
  const month = /^\d{4}-\d{2}$/.test(String(throughMonth || ""))
    ? String(throughMonth)
    : monthIso();
  const throughDate = [lastDateOfMonth(month), currentDate].sort()[0];
  // O painel administrativo precisa representar o cadastro inteiro. A
  // ausência de marcações significa saldo ainda não iniciado, não ausência do
  // funcionário no relatório.
  const allowed = employees.filter(
    (item) =>
      !employeeId || String(item.FuncionarioID) === String(employeeId),
  );
  const allowedIds = new Set(
    allowed.map((item) => String(item.FuncionarioID || "")),
  );
  const validRecords = records.filter((item) => {
    const date = normalizedDateKey(item.Data || item.DataHora);
    return (
      allowedIds.has(String(item.FuncionarioID || "")) &&
      item.Status !== "Substituído" &&
      /^\d{4}-\d{2}-\d{2}$/.test(date) &&
      date <= throughDate
    );
  });
  const firstPunches = firstPunchDatesByEmployee(validRecords);
  const recordsByEmployeeDate = new Map();
  validRecords.forEach((item) => {
    const date = normalizedDateKey(item.Data || item.DataHora);
    const key = `${item.FuncionarioID}|${date}`;
    const rows = recordsByEmployeeDate.get(key) || [];
    rows.push(item);
    recordsByEmployeeDate.set(key, rows);
  });
  const schedulesByEmployee = new Map();
  schedules.forEach((item) => {
    const id = String(item.FuncionarioID || "");
    if (!allowedIds.has(id)) return;
    const rows = schedulesByEmployee.get(id) || [];
    rows.push(item);
    schedulesByEmployee.set(id, rows);
  });
  const timeOffByEmployee = new Map();
  timeOff.forEach((item) => {
    const id = String(item.FuncionarioID || "");
    if (!allowedIds.has(id)) return;
    const rows = timeOffByEmployee.get(id) || [];
    rows.push(item);
    timeOffByEmployee.set(id, rows);
  });
  const justifiedDates = new Set(
    justifications
      .filter((item) => item.Status === "Aprovada")
      .map(
        (item) =>
          `${item.FuncionarioID}|${normalizedDateKey(item.Data)}`,
      ),
  );
  const movementTotals = new Map();
  movements.forEach((item) => {
    const id = String(item.FuncionarioID || "");
    const date = normalizedDateKey(item.Data);
    if (!allowedIds.has(id) || (date && date > throughDate)) return;
    movementTotals.set(
      id,
      Number(movementTotals.get(id) || 0) + hourBankMovementMinutes(item),
    );
  });

  const totals = [];
  allowed.forEach((employee) => {
    const id = String(employee.FuncionarioID || "");
    const start = firstPunches.get(id);
    const employeeSchedules = schedulesByEmployee.get(id) || [];
    const employeeTimeOff = timeOffByEmployee.get(id) || [];
    const adjustments = Number(movementTotals.get(id) || 0);
    let balance = adjustments;
    let worked = 0;
    let expected = 0;
    let pending = 0;
    const pendingDetails = [];
    const cltLimitDate = new Date(
      new Date(`${currentDate || throughDate}T12:00:00`).getTime() - 150 * 86400000,
    )
      .toISOString()
      .slice(0, 10);
    let olderPositiveMinutes = 0;
    for (let date = start; date && date <= throughDate; date = nextDateKey(date)) {
      const schedule = scheduleFor(employeeSchedules, id, date);
      const rows = recordsByEmployeeDate.get(`${id}|${date}`) || [];
      const approvedOff = employeeTimeOff.find(
        (item) =>
          ["Aprovada", "Concluída"].includes(item.Status) &&
          normalizedDateKey(item.DataInicio) <= date &&
          (item.DataFim
            ? normalizedDateKey(item.DataFim)
            : normalizedDateKey(item.DataInicio)) >= date,
      );
      const fixed =
        !approvedOff && isFixedOffForDate(employee, date, employeeTimeOff);
      const weekday = new Date(`${date}T12:00:00`).getDay();
      const scheduledDay = isScheduledWorkday(
        schedule,
        employee,
        weekday,
        date,
        employeeTimeOff,
      );
      if (
        !rows.length &&
        !approvedOff &&
        !fixed &&
        !scheduledDay
      ) {
        continue;
      }
      if (
        justifiedDates.has(`${id}|${date}`) ||
        ((approvedOff || fixed) && !rows.length)
      ) {
        continue;
      }
      const metrics = dayMetrics(rows, schedule, {
        expectedMinutes:
          scheduledDay && !approvedOff && !fixed
            ? scheduleExpectedMinutes(schedule)
            : 0,
        dateKey: date,
      });
      const state = dayBalanceState(date, metrics, currentDate);
      if (state.pending) {
        pending += 1;
        pendingDetails.push(
          describePendingDay(date, metrics, rows, schedule, currentDate),
        );
      } else {
        worked += Number(metrics.worked || 0);
        expected += Number(metrics.expected || 0);
        balance += Number(state.minutes || 0);
        if (date <= cltLimitDate && Number(state.minutes || 0) > 0) {
          olderPositiveMinutes += Number(state.minutes || 0);
        }
      }
    }
    const saldoVencendoMinutos =
      balance > 0 && olderPositiveMinutes > 0
        ? Math.min(balance, olderPositiveMinutes)
        : 0;
    totals.push({
      FuncionarioID: employee.FuncionarioID,
      Nome: employee.Nome,
      LojaID: employee.LojaID || "",
      NomeLoja: employee.NomeLoja || "",
      Ativo: asBoolean(employee.Ativo),
      trabalhadoMinutos: worked,
      trabalhadoTexto: minutesText(worked),
      previstoMinutos: expected,
      previstoTexto: minutesText(expected),
      ajustesMinutos: adjustments,
      ajustesTexto:
        (adjustments >= 0 ? "+" : "") + minutesText(adjustments),
      pendencias: pending,
      pendenciasDetalhes: pendingDetails.sort((a, b) =>
        b.data.localeCompare(a.data),
      ),
      saldoMinutos: balance,
      saldoTexto: (balance >= 0 ? "+" : "") + minutesText(balance),
      saldoVencendoMinutos,
      saldoVencendoTexto:
        saldoVencendoMinutos > 0 ? minutesText(saldoVencendoMinutos) : "",
      prazoLegalAlerta: saldoVencendoMinutos > 0,
      desde: start || "",
      ate: throughDate,
    });
  });
  const totalMinutos = totals
    .filter((item) => item.Ativo !== false)
    .reduce((sum, item) => sum + Number(item.saldoMinutos || 0), 0);
  return {
    month,
    throughDate,
    employees: totals,
    totalMinutos,
    totalTexto:
      (totalMinutos >= 0 ? "+" : "") + minutesText(totalMinutos),
  };
};

async function clockContext(filters = {}) {
  const profile = await runtime.requireProfile();
  const currentDay = todayIso();
  const currentMonth = currentDay.slice(0, 7);
  const month = /^\d{4}-\d{2}$/.test(String(filters.month || ""))
    ? String(filters.month)
    : currentMonth;
  const recordPeriods = new Set([month]);
  if (month === currentMonth) {
    recordPeriods.add(previousDateKey(currentDay).slice(0, 7));
  }
  const [employees, records, schedules, adjustments, timeOff, justifications, bankMovements] =
    await Promise.all([
      runtime.list("Funcionarios", { profile }),
      runtime.listPeriods("RegistrosPonto", [...recordPeriods], { profile }),
      runtime.list("JornadasPonto", { profile }),
      runtime.list("AjustesPonto", { profile }),
      runtime.list("Folgas", { profile }),
      runtime.list("JustificativasPonto", { profile }),
      runtime.list("BancoHorasMovimentos", { profile }),
    ]);
  const trackingRecords =
    filters.includeHistoricalStart === true && isAdmin(profile)
      ? await runtime.list("RegistrosPonto", { profile })
      : records;
  let allowed = employees.filter((item) => asBoolean(item.Ativo));
  if (filters.funcionarioId) {
    allowed = allowed.filter(
      (item) => item.FuncionarioID === filters.funcionarioId,
    );
  }
  const allowedIds = new Set(allowed.map((item) => item.FuncionarioID));
  const monthRecords = records
    .filter(
      (item) =>
        allowedIds.has(item.FuncionarioID) &&
        normalizedDateKey(item.Data).slice(0, 7) === month &&
        item.Status !== "Substituído",
    )
    .sort(compareRecordsByDateTime);
  const monthAdjustments = adjustments.filter(
    (item) =>
      allowedIds.has(item.FuncionarioID) &&
      (normalizedDateKey(item.Data).slice(0, 7) === month ||
        item.Status === "Pendente"),
  );
  const normProfileEmpId = String(profile.FuncionarioID ?? "").trim();
  const ownEmployee = allowed.find(
    (item) => String(item.FuncionarioID ?? "").trim() === normProfileEmpId,
  );
  const operationalDay = ownEmployee
    ? operationalDayFor(
        records,
        schedules,
        ownEmployee.FuncionarioID,
      )
    : todayIso();
  const ownSchedule = ownEmployee
    ? (scheduleFor(schedules, ownEmployee.FuncionarioID, operationalDay) ||
       defaultScheduleFor(ownEmployee.FuncionarioID, ownEmployee.LojaID, ownEmployee.Email))
    : null;
  const todayRecords = ownEmployee
    ? records
        .filter(
          (item) =>
            String(item.FuncionarioID ?? "").trim() === String(ownEmployee.FuncionarioID ?? "").trim() &&
            normalizedDateKey(item.Data) === operationalDay &&
            item.Status !== "Substituído",
        )
        .sort(compareRecordsByDateTime)
    : [];
  const todayTimeOff = ownEmployee
    ? timeOff.find(
        (item) =>
          item.FuncionarioID === ownEmployee.FuncionarioID &&
          ["Aprovada", "Concluída"].includes(item.Status) &&
          normalizedDateKey(item.DataInicio) <= operationalDay &&
          (item.DataFim
            ? normalizedDateKey(item.DataFim)
            : normalizedDateKey(item.DataInicio)) >= operationalDay,
      )
    : null;
  const fixedOff =
    !!ownEmployee &&
    !todayTimeOff &&
    isFixedOffForDate(ownEmployee, operationalDay, timeOff);

  // Index once rather than scanning the entire month's records for each employee/day.
  const rowsByEmployeeDay = new Map();
  for (const row of monthRecords) {
    let byDay = rowsByEmployeeDay.get(row.FuncionarioID);
    if (!byDay) rowsByEmployeeDay.set(row.FuncionarioID, byDay = new Map());
    const day = normalizedDateKey(row.Data);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(row);
  }
  const approvedJustifications = new Map();
  for (const item of justifications) {
    if (item.Status !== "Aprovada") continue;
    let byDay = approvedJustifications.get(item.FuncionarioID);
    if (!byDay) approvedJustifications.set(item.FuncionarioID, byDay = new Map());
    const day = normalizedDateKey(item.Data);
    if (!byDay.has(day)) byDay.set(day, item);
  }
  const days = [];
  const [year, monthNumber] = month.split("-").map(Number);
  const monthDays = new Date(year, monthNumber, 0).getDate();
  const trackingStartByEmployee =
    firstPunchDatesByEmployee(trackingRecords);
  for (const employee of allowed) {
    const employeeTimeOff = timeOff.filter(item => item.FuncionarioID === employee.FuncionarioID);
    const employeeSchedules = schedules.filter(item => String(item.FuncionarioID ?? "").trim() === String(employee.FuncionarioID ?? "").trim());
    const employeeRowsByDay = rowsByEmployeeDay.get(employee.FuncionarioID);
    const employeeJustifications = approvedJustifications.get(employee.FuncionarioID);
    for (let day = 1; day <= monthDays; day += 1) {
      const dateKey = `${month}-${String(day).padStart(2, "0")}`;
      if (dateKey > currentDay) continue;
      const trackingStart = trackingStartByEmployee.get(
        employee.FuncionarioID,
      );
      const justification = employeeJustifications?.get(dateKey);
      if ((!trackingStart || dateKey < trackingStart) && !justification) continue;
      const schedule = scheduleFor(employeeSchedules, employee.FuncionarioID, dateKey);
      const rows = employeeRowsByDay?.get(dateKey) || [];
      const approvedOff = employeeTimeOff.find(
        (item) =>
          item.FuncionarioID === employee.FuncionarioID &&
          ["Aprovada", "Concluída"].includes(item.Status) &&
          normalizedDateKey(item.DataInicio) <= dateKey &&
          (item.DataFim
            ? normalizedDateKey(item.DataFim)
            : normalizedDateKey(item.DataInicio)) >= dateKey,
      );
      const weekday = new Date(`${dateKey}T12:00:00`).getDay();
      const fixed =
        !approvedOff && isFixedOffForDate(employee, dateKey, employeeTimeOff);
      const scheduledDay = isScheduledWorkday(
        schedule,
        employee,
        weekday,
        dateKey,
        employeeTimeOff,
      );
      if (
        !rows.length &&
        !approvedOff &&
        !fixed &&
        !scheduledDay
      ) {
        continue;
      }
      const metrics = dayMetrics(rows, schedule, {
        expectedMinutes:
          scheduledDay && !approvedOff && !fixed
            ? scheduleExpectedMinutes(schedule)
            : 0,
        dateKey,
      });
      const balanceState = justification
        ? { minutes: 0, text: "Justificado", pending: false }
        : dayBalanceState(dateKey, metrics, currentDay);
      days.push({
        funcionarioId: employee.FuncionarioID,
        nome: employee.Nome,
        data: dateKey,
        entrada: metrics.entrada,
        saidaIntervalo: metrics.saidaIntervalo,
        retornoIntervalo: metrics.retornoIntervalo,
        saida: metrics.saida,
        horaSaidaPrevista: calculateSuggestedExit(
          schedule,
          metrics.entrada || rows[0]?.DataHora,
        ),
        trabalhadoMinutos: metrics.worked,
        trabalhadoTexto: minutesText(metrics.worked),
        previstoMinutos: metrics.expected,
        previstoTexto: minutesText(metrics.expected),
        saldoMinutos: balanceState.minutes,
        saldoTexto: balanceState.text,
        saldoPendente: balanceState.pending,
        revisaoObrigatoria: metrics.reviewRequired,
        folga: !!approvedOff,
        folgaTipo: approvedOff?.TipoFolga || "",
        folgaFixa: fixed,
        trabalhou: rows.length > 0,
        justificado: !!justification,
        justificativaId: justification?.JustificativaPontoID || "",
        justificativaTipo: justification?.Tipo || "",
        justificativaObservacao: justification?.Observacao || "",
      });
    }
  }
  const validDays = balanceDays(days);
  const totals = validDays.reduce(
    (result, item) => {
      result.worked += Number(item.trabalhadoMinutos || 0);
      result.expected += Number(item.previstoMinutos || 0);
      result.balance += Number(item.saldoMinutos || 0);
      return result;
    },
    { worked: 0, expected: 0, balance: 0 },
  );
  const monthBankMovements = bankMovements.filter(
    (item) =>
      allowedIds.has(String(item.FuncionarioID || "")) &&
      normalizedDateKey(item.Data).slice(0, 7) === month,
  );
  const movementsBalance = monthBankMovements.reduce(
    (sum, item) => sum + hourBankMovementMinutes(item),
    0,
  );
  const finalBalanceMinutes = totals.balance + movementsBalance;
  return {
    month,
    date: operationalDay,
    employees: allowed,
    records: monthRecords,
    schedules: schedules.filter((item) =>
      allowedIds.has(item.FuncionarioID),
    ),
    locations: [],
    adjustments: monthAdjustments,
    bankMovements: monthBankMovements,
    justifications: justifications.filter(
      (item) =>
        allowedIds.has(item.FuncionarioID) &&
        normalizedDateKey(item.Data).slice(0, 7) === month,
    ),
    days,
    todayRecords,
    nextAction:
      ownEmployee && !todayTimeOff && !fixedOff
        ? nextClockAction(todayRecords, ownSchedule)
        : "",
    breakDurationMinutes: Number(ownSchedule?.DuracaoIntervaloMinutos || 0),
    flexibleTwoShifts: asBoolean(ownSchedule?.HorarioFlexivelDoisTurnos),
    offToday: !!todayTimeOff || fixedOff,
    offTodayLabel: todayTimeOff
      ? /f[eé]rias/i.test(String(todayTimeOff.TipoFolga || ""))
        ? "De férias hoje"
        : "De folga hoje"
      : fixedOff
        ? "Folga fixa hoje"
        : "",
    summary: {
      trabalhadoMinutos: totals.worked,
      previstoMinutos: totals.expected,
      saldoMinutos: finalBalanceMinutes,
      trabalhadoTexto: minutesText(totals.worked),
      previstoTexto: minutesText(totals.expected),
      saldoTexto:
        (finalBalanceMinutes >= 0 ? "+" : "") +
        minutesText(finalBalanceMinutes),
    },
  };
}

async function quickClockContext() {
  const profile = await runtime.requireProfile();
  const unavailable = () => ({
    month: monthIso(),
    date: todayIso(),
    todayRecords: [],
    records: [],
    days: [],
    adjustments: [],
    nextAction: "",
    offToday: false,
    offTodayLabel: "",
    breakDurationMinutes: 0,
    flexibleTwoShifts: false,
    summary: {},
  });
  if (!profile.FuncionarioID) return unavailable();
  const [employee, records, schedules, timeOff] = await Promise.all([
    runtime.getById("Funcionarios", profile.FuncionarioID),
    runtime.listPeriods("RegistrosPonto", [monthIso(), previousDateKey(todayIso()).slice(0, 7)], { profile }),
    runtime.list("JornadasPonto", { profile }),
    runtime.list("Folgas", { profile }),
  ]);
  if (!employee || !asBoolean(employee.Ativo)) {
    return unavailable();
  }
  const empId = String(employee.FuncionarioID ?? "").trim();
  const operationalDay = operationalDayFor(
    records,
    schedules,
    empId,
  );
  const foundSchedule = scheduleFor(
    schedules,
    empId,
    operationalDay,
  );
  const schedule =
    foundSchedule && asBoolean(foundSchedule.Ativa)
      ? foundSchedule
      : defaultScheduleFor(empId, employee.LojaID, employee.Email);
  const todayRecords = records
    .filter(
      (item) =>
        String(item.FuncionarioID ?? "").trim() === empId &&
        normalizedDateKey(item.Data) === operationalDay &&
        item.Status !== "Substituído",
    )
    .sort(compareRecordsByDateTime);
  const approvedOff = timeOff.find(
    (item) =>
      String(item.FuncionarioID ?? "").trim() === empId &&
      ["Aprovada", "Concluída"].includes(item.Status) &&
      normalizedDateKey(item.DataInicio) <= operationalDay &&
      (item.DataFim
        ? normalizedDateKey(item.DataFim)
        : normalizedDateKey(item.DataInicio)) >= operationalDay,
  );
  const fixedOff =
    !approvedOff &&
    isFixedOffForDate(employee, operationalDay, timeOff);
  const operationalWeekday = new Date(`${operationalDay}T12:00:00`).getDay();
  const scheduledDay = isScheduledWorkday(
    schedule,
    employee,
    operationalWeekday,
    operationalDay,
    timeOff,
  );
  const metrics = dayMetrics(todayRecords, schedule, {
    expectedMinutes:
      scheduledDay && !approvedOff && !fixedOff
        ? scheduleExpectedMinutes(schedule)
        : 0,
    dateKey: operationalDay,
  });
  return {
    month: operationalDay.slice(0, 7),
    date: operationalDay,
    todayRecords,
    records: todayRecords,
    days: [],
    adjustments: [],
    nextAction:
      !approvedOff && !fixedOff
        ? nextClockAction(todayRecords, schedule)
        : "",
    breakDurationMinutes: Number(schedule?.DuracaoIntervaloMinutos || 0),
    flexibleTwoShifts: asBoolean(schedule?.HorarioFlexivelDoisTurnos),
    offToday: !!approvedOff || fixedOff,
    offTodayLabel: approvedOff
      ? /f[eé]rias/i.test(String(approvedOff.TipoFolga || ""))
        ? "De férias hoje"
        : "De folga hoje"
      : fixedOff
        ? "Folga fixa hoje"
        : "",
    summary: {
      trabalhadoMinutos: metrics.worked,
      previstoMinutos: metrics.expected,
      saldoMinutos: metrics.balance,
      trabalhadoTexto: minutesText(metrics.worked),
      previstoTexto: minutesText(metrics.expected),
      saldoTexto:
        (metrics.balance >= 0 ? "+" : "") + minutesText(metrics.balance),
    },
  };
}

export function createClockHandlers() {
  return {
    async getTimeClockSettingsWithSession(args) {
      dropClientToken(args);
      const profile = await runtime.requireProfile();
      const [schedules, locations] = await Promise.all([
        runtime.list("JornadasPonto", { profile }),
        runtime.list("LocaisPonto", { profile }),
      ]);
      return success({ schedules, locations }, "Configurações carregadas.");
    },

    async saveTimeClockEmployeeConfig(args) {
      const profile = await runtime.requireProfile();
      requireManager(profile);
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const employee = await runtime.getById(
        "Funcionarios",
        payload.funcionarioId || payload.FuncionarioID,
      );
      assert(employee, "Funcionário não encontrado.");
      scopeRecord(profile, employee);
      const employeeSchedules = (
        await runtime.list("JornadasPonto", { profile })
      ).filter(
        (item) => item.FuncionarioID === employee.FuncionarioID,
      );
      const existing =
        scheduleFor(
          employeeSchedules,
          employee.FuncionarioID,
          todayIso(),
        ) ||
        employeeSchedules.sort((a, b) =>
          String(b.DataAtualizacao || b.VigenteDe || "").localeCompare(
            String(a.DataAtualizacao || a.VigenteDe || ""),
          ),
        )[0];
      const today = todayIso();
      const existingStart = normalizedDateKey(existing?.VigenteDe || "");
      const nextDiasTrabalho = payload.diasTrabalho || "1,2,3,4,5";
      const nextCargaDiaria = Number(payload.cargaDiariaMinutos || 0);
      const nextEntrada = payload.horaEntrada || "";
      const nextSaidaInt = payload.horaSaidaIntervalo || "";
      const nextRetornoInt = payload.horaRetornoIntervalo || "";
      const nextSaida = payload.horaSaida || "";
      const nextIntervalo = Number(payload.duracaoIntervaloMinutos || 0);
      const nextFlex = payload.horarioFlexivelDoisTurnos === true;
      const scheduleChanged =
        Boolean(existing) &&
        (String(existing.DiasTrabalho || "") !== String(nextDiasTrabalho) ||
          Number(existing.CargaDiariaMinutos || 0) !== nextCargaDiaria ||
          String(existing.HoraEntrada || "") !== String(nextEntrada) ||
          String(existing.HoraSaidaIntervalo || "") !== String(nextSaidaInt) ||
          String(existing.HoraRetornoIntervalo || "") !== String(nextRetornoInt) ||
          String(existing.HoraSaida || "") !== String(nextSaida) ||
          Number(existing.DuracaoIntervaloMinutos || 0) !== nextIntervalo ||
          asBoolean(existing.HorarioFlexivelDoisTurnos) !== nextFlex);
      const shouldVersionSchedule =
        Boolean(existing) &&
        scheduleChanged &&
        Boolean(existingStart) &&
        existingStart < today;

      if (shouldVersionSchedule) {
        await runtime.upsert("JornadasPonto", {
          ...existing,
          VigenteAte: previousDateKey(today),
          DataAtualizacao: nowIso(),
          AtualizadoPor: profile.Email,
        });
      }

      const schedule = await runtime.upsert("JornadasPonto", {
        ...(shouldVersionSchedule ? {} : existing || {}),
        JornadaPontoID: shouldVersionSchedule
          ? uuid()
          : existing?.JornadaPontoID || uuid(),
        FuncionarioID: employee.FuncionarioID,
        EmailFuncionario: payload.email || employee.Email,
        LojaID: employee.LojaID,
        TipoJornada: payload.tipoJornada || "Completa",
        HorarioFlexivelDoisTurnos: nextFlex,
        CargaDiariaMinutos: nextCargaDiaria,
        CargaSemanalMinutos: Number(payload.cargaSemanalMinutos || 0),
        HoraEntrada: nextEntrada,
        HoraSaidaIntervalo: nextSaidaInt,
        HoraRetornoIntervalo: nextRetornoInt,
        HoraSaida: nextSaida,
        DuracaoIntervaloMinutos: nextIntervalo,
        DiasTrabalho: nextDiasTrabalho,
        ToleranciaMinutos: Number(payload.toleranciaMinutos || 0),
        BancoHorasAtivo: payload.bancoHorasAtivo !== false,
        Ativa: true,
        DataAtualizacao: nowIso(),
        AtualizadoPor: profile.Email,
        VigenteDe: shouldVersionSchedule
          ? today
          : existing?.VigenteDe || today,
        VigenteAte: "",
      });
      await audit(
        "Configurar jornada",
        "Ponto",
        schedule.JornadaPontoID,
        { after: schedule },
      );
      return success(schedule, "Jornada guardada.");
    },

    async saveTimeClockStoreLocation(args) {
      const profile = await runtime.requireProfile();
      requireManager(profile);
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const store = await runtime.getById(
        "Lojas",
        payload.lojaId || payload.LojaID,
      );
      assert(store, "Loja não encontrada.");
      scopeRecord(profile, store);
      const latitude = coordinateNumber(payload.latitude);
      const longitude = coordinateNumber(payload.longitude);
      assert(
        Number.isFinite(latitude) &&
          Number.isFinite(longitude) &&
          Math.abs(latitude) <= 90 &&
          Math.abs(longitude) <= 180 && !(latitude === 0 && longitude === 0),
        "Informe latitude e longitude válidas.",
      );
      const requestedRadius = payload.raioMetros == null || payload.raioMetros === "" ? 150 : coordinateNumber(payload.raioMetros);
      assert(Number.isFinite(requestedRadius) && requestedRadius > 0, "Informe um raio de ponto válido em metros.");
      const existing = await runtime.findOne(
        "LocaisPonto",
        "LojaID",
        store.LojaID,
      );
      const location = await runtime.upsert("LocaisPonto", {
        ...(existing || {}),
        LocalPontoID: existing?.LocalPontoID || uuid(),
        LojaID: store.LojaID,
        NomeLoja: store.NomeLoja,
        Latitude: latitude,
        Longitude: longitude,
        RaioMetros: Math.max(20, requestedRadius),
        Ativo: true,
        DataAtualizacao: nowIso(),
        AtualizadoPor: profile.Email,
      });
      return success(location, "Local do ponto guardado.");
    },

    async getTimeClockDataWithSession(args) {
      const values = dropClientToken(args);
      return success(await clockContext(values[0] || {}), "Ponto carregado.");
    },

    async getTimeClockQuickStatusWithSession(args) {
      dropClientToken(args);
      return success(await quickClockContext(), "Ponto pronto.");
    },

    async prepareTimeClockSelfieUpload(args) {
      dropClientToken(args);
      await warmSelfieDriveService();
      return success({ ready: true }, "Serviço de selfie preparado.");
    },

    async getPendingTimeClockPunches() {
      const profile = await runtime.requireProfile();
      const uid = runtime.auth?.currentUser?.uid || profile.UsuarioID;
      const rows = (await clockAttemptStore.list(uid)).filter((row) => row.kind !== "draft" && row.employeeId === String(profile.FuncionarioID));
      return success(rows.map(({ requestId, type, day, createdAt }) => ({ requestId, type, day, createdAt })), "Tentativas pendentes carregadas.");
    },

    async retryPendingTimeClockPunches() {
      const profile = await runtime.requireProfile();
      const uid = runtime.auth?.currentUser?.uid || profile.UsuarioID;
      return withClockPunchLock(uid, async () => {
        const attempts = (await clockAttemptStore.list(uid)).filter((row) => row.kind !== "draft" && row.employeeId === String(profile.FuncionarioID));
        const results = [];
        for (const attempt of attempts) {
          assert(String(attempt.record?.LojaID) === String(profile.LojaID), "O vínculo da loja mudou. Solicite a conferência da tentativa ao gestor.");
          try {
            const saved = await persistClockAttempt(uid, attempt);
            results.push({ requestId: attempt.requestId, saved });
          } catch (error) {
            results.push({ requestId: attempt.requestId, error: error.message, code: error.code || "" });
            break; // Preserve order; an exit must not overtake an unconfirmed entry.
          }
        }
        return success(results, "Recuperação do ponto concluída.");
      });
    },

    async verifyOrDiscardTimeClockAttempt(args) {
      const profile = await runtime.requireProfile();
      const ownerUid = runtime.auth?.currentUser?.uid || profile.UsuarioID;
      assert(ownerUid, "Sua sessão expirou. Entre novamente.");
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const requestId = String(payload.requestId || "").replace(/^draft:/, "").trim();
      assert(/^[A-Za-z0-9-]{16,100}$/.test(requestId), "Identificador da tentativa inválido.");
      return withClockPunchLock(ownerUid, async () => {
        assertClockUser(ownerUid);
        const existing = await runtime.getByIdFromServer("RegistrosPonto", requestId);
        assertClockUser(ownerUid);
        if (existing !== null) {
          assert(
            existing?.RequestID === requestId &&
              String(existing.FuncionarioID) === String(profile.FuncionarioID),
            "O servidor retornou um registro divergente para este identificador.",
          );
          await discardClockDraft(ownerUid, requestId);
          runtime.invalidateTableCache?.("RegistrosPonto");
          return success({ recovered: true, discarded: false, record: existing }, "Marcação já estava confirmada no servidor.");
        }
        await discardClockDraft(ownerUid, requestId);
        return success({ recovered: false, discarded: true, record: null }, "Tentativa antiga descartada com segurança.");
      });
    },

    async registerTimeClockPunch(args) {
      const profile = await runtime.requireProfile();
      const ownerUid = runtime.auth?.currentUser?.uid || profile.UsuarioID;
      assert(ownerUid, "Sua sessão expirou. Entre novamente.");
      return withClockPunchLock(ownerUid, async () => {
        assert(runtime.auth?.currentUser?.uid === ownerUid, "A conta conectada mudou. Entre novamente antes de recuperar o ponto.");
        runtime.invalidateTableCache?.("RegistrosPonto");
        const values = dropClientToken(args);
        const payload = values[0] || {};
        const requestId = String(payload.requestId || "").trim();
        assert(/^[A-Za-z0-9-]{16,100}$/.test(requestId), "Atualize a tela e tente registrar o ponto novamente.");
        const previousAttempt = await clockAttemptStore.get(ownerUid, requestId);
        const capturedAt = previousAttempt?.createdAt || payload.capturedAt || nowIso();
        const captureDate = new Date(capturedAt);
        assert(Number.isFinite(captureDate.getTime()) && captureDate.getTime() <= Date.now() + 60000,
          "Horário da tentativa inválido. Atualize o ponto.");
        const employeeId = String(profile.FuncionarioID || "");
        const storeId = String(profile.LojaID || "");
        assert(employeeId, "Usuário sem funcionário vinculado.");
        assert(storeId, "Usuário sem loja vinculada.");
        const [employee, locations, schedules, allRecords] = await Promise.all([
          runtime.getById("Funcionarios", employeeId),
          readClockLocations(profile.LojaID),
          runtime.list("JornadasPonto", { profile }),
          runtime.listPeriods(
            "RegistrosPonto",
            [...new Set([monthIso(), previousDateKey(todayIso()).slice(0, 7), monthIso(captureDate)])],
            { profile },
          ),
        ]);
        assert(employee && asBoolean(employee.Ativo), "Funcionário inativo.");
        const empId = String(employee.FuncionarioID ?? "").trim();
        assert(empId === employeeId, "O cadastro retornou outro vínculo de funcionário. Atualize a sessão e peça à gerência para conferir seu acesso.");
        if (previousAttempt) {
          assert(previousAttempt.employeeId === empId && String(previousAttempt.record.LojaID) === String(employee.LojaID),
            "O vínculo do funcionário mudou. Solicite a conferência da tentativa ao gestor.");
          const normalizedAttempt = {
            ...previousAttempt,
            record: {
              ...previousAttempt.record,
              FuncionarioID: profile.FuncionarioID,
              LojaID: profile.LojaID,
              ...(Number.isFinite(Date.parse(previousAttempt.record?.DataHora || ""))
                ? { DataHora: new Date(previousAttempt.record.DataHora).toISOString() }
                : {}),
            },
          };
          // Se uma tentativa anterior falhou por rejeição de regra RTDB e o usuário forneceu
          // uma nova leitura de GPS válida, revalida e atualiza as coordenadas reutilizando a foto já enviada.
          const hasFreshCoords =
            Number.isFinite(coordinateNumber(payload.latitude)) &&
            Number.isFinite(coordinateNumber(payload.longitude)) &&
            Number.isFinite(coordinateNumber(payload.accuracy));
          if (previousAttempt.lastErrorCode === "database/permission-denied" && hasFreshCoords) {
            const refreshedLoc = await resolveClockStoreLocation(employee, profile, locations);
            let refreshedGeo;
            try { refreshedGeo = checkClockGeofence(payload, refreshedLoc); }
            catch (error) {
              error.capturedAt = captureDate.toISOString();
              error.locationTimestamp = payload.locationTimestamp;
              throw error;
            }
            const locTs = Number(payload.locationTimestamp);
            const hasLocTs = Number.isFinite(locTs) && locTs > 0 && Number.isFinite(new Date(locTs).getTime());
            normalizedAttempt.record = {
              ...normalizedAttempt.record,
              Latitude: refreshedGeo.latitude,
              Longitude: refreshedGeo.longitude,
              PrecisaoMetros: refreshedGeo.accuracy,
              DistanciaLojaMetros: refreshedGeo.distance,
              DentroRaio: true,
              LocalPontoID: refreshedLoc.LocalPontoID || "",
              LocalizacaoOrigem: refreshedLoc.LocalizacaoOrigem,
              RaioValidadoMetros: refreshedGeo.radius,
              LocalizacaoValidacao: refreshedGeo.mode,
              ...(hasLocTs ? {
                LocalizacaoDataHora: new Date(locTs).toISOString(),
                LocalizacaoPosteriorCaptura: locTs > captureDate.getTime() + 5000,
              } : {}),
            };
            assertClockRecordRuleReady(normalizedAttempt.record, profile, refreshedLoc);
            delete normalizedAttempt.lastError;
            delete normalizedAttempt.lastErrorCode;
            delete normalizedAttempt.lastErrorAt;
            await clockAttemptStore.put(ownerUid, normalizedAttempt);
          } else if (
            normalizedAttempt.record.FuncionarioID !== previousAttempt.record.FuncionarioID ||
            normalizedAttempt.record.LojaID !== previousAttempt.record.LojaID ||
            normalizedAttempt.record.DataHora !== previousAttempt.record.DataHora
          ) {
            await clockAttemptStore.put(ownerUid, normalizedAttempt);
          }
          const saved = await persistClockAttempt(ownerUid, normalizedAttempt);
          return success({ ...saved, ProximaMarcacao: nextClockActionAfterSave(allRecords, schedules, empId, saved) },
            `Ponto recuperado: ${saved.TipoMarcacao}.`);
        }
        const loc = await resolveClockStoreLocation(employee, profile, locations);
        const day = operationalDayFor(
          allRecords,
          schedules,
          empId,
          captureDate,
        );
        const foundSchedule = scheduleFor(
          schedules,
          empId,
          day,
        );
        const schedule =
          foundSchedule && asBoolean(foundSchedule.Ativa)
            ? foundSchedule
            : defaultScheduleFor(empId, employee.LojaID, employee.Email);
        let geofence;
        try { geofence = checkClockGeofence(payload, loc); }
        catch (error) {
          error.capturedAt = captureDate.toISOString();
          error.locationTimestamp = payload.locationTimestamp;
          throw error;
        }
        const { latitude, longitude, accuracy, distance, radius, mode: locationMode } = geofence;
        const locationTimestamp = Number(payload.locationTimestamp);
        const hasLocationTimestamp = Number.isFinite(locationTimestamp) && locationTimestamp > 0 && Number.isFinite(new Date(locationTimestamp).getTime());
        const records = allRecords.filter(
          (item) =>
            String(item.FuncionarioID ?? "").trim() === empId &&
            normalizedDateKey(item.Data) === day &&
            item.Status !== "Substituído",
        );
        const repeated = requestId
          ? records.find((item) => item.RequestID === requestId)
          : null;
        if (repeated) {
          const confirmed = await runtime.getByIdFromServer("RegistrosPonto", repeated.RegistroPontoID);
          assert(confirmed?.RequestID === repeated.RequestID && String(confirmed.FuncionarioID) === empId,
            "O servidor não confirmou a marcação anterior. Atualize o ponto e tente novamente.");
          return success(
            {
              ...confirmed,
              ProximaMarcacao: nextClockAction(records, schedule),
            },
            `Ponto já registrado: ${repeated.TipoMarcacao}.`,
          );
        }

        // 1. Blindagem Anti-Bounce CLT / Portaria 671 MTE:
        // Duas marcações de ponto com intervalo inferior a 60 segundos são tratadas como duplicidade ou toque acidental.
        // Retorna a marcação recém-efetuada com idempotência estrita sem gravar nova fase nem avançar indevidamente.
        const validRecordsToday = records
          .filter((r) => r.Status !== "Substituído" && r.DataHora)
          .sort((a, b) => new Date(b.DataHora).getTime() - new Date(a.DataHora).getTime());
        const lastRecordToday = validRecordsToday[0];
        if (lastRecordToday) {
          const lastPunchTime = new Date(lastRecordToday.DataHora).getTime();
          const nowMs = captureDate.getTime();
          const diffSeconds = Math.round((nowMs - lastPunchTime) / 1000);
          if (diffSeconds >= 0 && diffSeconds < 60) {
            const confirmed = await runtime.getByIdFromServer("RegistrosPonto", lastRecordToday.RegistroPontoID);
            assert(confirmed?.RequestID === lastRecordToday.RequestID && String(confirmed.FuncionarioID) === empId,
              "O servidor não confirmou a marcação anterior. Atualize o ponto e tente novamente.");
            return success(
              {
                ...confirmed,
                ProximaMarcacao: nextClockAction(records, schedule),
              },
              `Ponto já registrado há ${diffSeconds}s: ${lastRecordToday.TipoMarcacao}.`,
            );
          }
        }

        const next = nextClockAction(records, schedule);
        const expected = String(payload.expectedAction || next).toUpperCase();

        // Idempotência inteligente: se a ação esperada já foi gravada hoje (ex: duplo toque ou retry após timeout):
        const alreadyDoneExpected = records.find(
          (item) => item.TipoMarcacao === expected && item.Status !== "Substituído",
        );

        let type = next;
        if (expected === "SEM_DESCANSO" && next === "SAIDA_INTERVALO") {
          type = "SEM_DESCANSO";
        } else if (expected === next) {
          type = next;
        } else if (!payload.expectedAction && next) {
          type = next;
        } else if (alreadyDoneExpected) {
          const doneTime = new Date(alreadyDoneExpected.DataHora).getTime();
          const isRecent = Number.isFinite(doneTime) && Math.abs(captureDate.getTime() - doneTime) < 60000;
          if (isRecent || !next) {
            const confirmed = await runtime.getByIdFromServer("RegistrosPonto", alreadyDoneExpected.RegistroPontoID);
            assert(confirmed?.RequestID === alreadyDoneExpected.RequestID && String(confirmed.FuncionarioID) === empId,
              "O servidor não confirmou a marcação anterior. Atualize o ponto e tente novamente.");
            return success(
              {
                ...confirmed,
                ProximaMarcacao: next,
              },
              `Ponto já registrado: ${alreadyDoneExpected.TipoMarcacao}.`,
            );
          }
          assert(false, "Esta etapa já foi registrada. Atualize o ponto antes de registrar a próxima marcação.");
        } else {
          assert(expected === next, "A tela estava desatualizada. Atualize o ponto.");
        }
        assert(type, "A jornada de hoje já foi concluída.");
        const punchTimestamp = captureDate.toISOString();
        const punchHash = await sha256Hex(
          `${requestId}|${employee.FuncionarioID}|${employee.LojaID}|${punchTimestamp}|${type}|${latitude.toFixed(6)}|${longitude.toFixed(6)}`,
        );
        const record = {
          RegistroPontoID: requestId,
          FuncionarioID: profile.FuncionarioID,
          NomeFuncionario: employee.Nome,
          EmailFuncionario: employee.Email,
          LojaID: profile.LojaID,
          NomeLoja: employee.NomeLoja,
          Data: day,
          TipoMarcacao: type,
          DataHora: punchTimestamp,
          Latitude: latitude,
          Longitude: longitude,
          PrecisaoMetros: accuracy,
          DistanciaLojaMetros: distance,
          DentroRaio: true,
          LocalPontoID: loc.LocalPontoID || "",
          LocalizacaoOrigem: loc.LocalizacaoOrigem,
          RaioValidadoMetros: radius,
          LocalizacaoValidacao: locationMode,
          ...(hasLocationTimestamp ? {
            LocalizacaoDataHora: new Date(locationTimestamp).toISOString(),
            LocalizacaoPosteriorCaptura: locationTimestamp > captureDate.getTime() + 5000,
          } : {}),
          Origem: "Aplicação web · selfie no Google Drive + localização",
          SelfieStorage: "Google Drive",
          ComprovanteHashSHA256: punchHash,
          NumeroRegistro: requestId,
          Portaria671Valido: false,
          Status: "Válido",
          Observacoes:
            type === "SEM_DESCANSO"
              ? "Descanso não realizado; período mantido como trabalhado."
              : "",
          Ajustado: false,
          RegistroOriginalID: "",
          DataCriacao: punchTimestamp,
          ForaHorario: false,
          CriadoPor: profile.Email,
          RequestID: requestId,
        };
        assertClockRecordRuleReady(record, profile, loc);
        const attempt = {
          requestId,
          employeeId: empId,
          day,
          type,
          createdAt: punchTimestamp,
          selfieDataUrl: validateClockSelfie(payload.selfieDataUrl),
          record,
        };
        const saved = await persistClockAttempt(ownerUid, attempt);
        return success(
          {
            ...saved,
            ProximaMarcacao: nextClockActionAfterSave(allRecords, schedules, empId, saved),
          },
          `Ponto registrado: ${type}.`,
        );
      });
    },

    async registerTimeClockManualPunch(args) {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const employee = await runtime.getById(
        "Funcionarios",
        payload.funcionarioId,
      );
      assert(employee, "Funcionário não encontrado.");
      assert(clockTypes.includes(payload.tipoMarcacao), "Tipo inválido.");
      assert(String(payload.motivo || "").trim(), "Informe o motivo.");
      const dateTime = new Date(payload.dataHora);
      assert(
        Number.isFinite(dateTime.getTime()) &&
          dateTime.getTime() <= Date.now() + 5 * 60000,
        "Informe um horário válido e não futuro.",
      );
      const saved = await runtime.upsert("RegistrosPonto", {
        RegistroPontoID: uuid(),
        FuncionarioID: employee.FuncionarioID,
        NomeFuncionario: employee.Nome,
        EmailFuncionario: employee.Email,
        LojaID: employee.LojaID,
        NomeLoja: employee.NomeLoja,
        Data: payload.dataOperacional || todayIso(dateTime),
        TipoMarcacao: payload.tipoMarcacao,
        DataHora: dateTime.toISOString(),
        Latitude: "",
        Longitude: "",
        PrecisaoMetros: "",
        DistanciaLojaMetros: "",
        DentroRaio: true,
        Origem: "Lançamento administrativo",
        Status: "Válido",
        Observacoes: payload.motivo,
        Ajustado: true,
        RegistroOriginalID: "",
        DataCriacao: nowIso(),
        ForaHorario: false,
        CriadoPor: profile.Email,
      });
      await audit(
        "Lançar ponto manual",
        "Ponto",
        saved.RegistroPontoID,
        { after: saved },
      );
      return success(saved, "Ponto lançado com auditoria.");
    },

    async requestTimeClockAdjustment(args) {
      const profile = await runtime.requireProfile();
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const record = await runtime.getById(
        "RegistrosPonto",
        payload.registroPontoId,
      );
      assert(record, "Registro de ponto não encontrado.");
      scopeRecord(profile, record);
      const requestedDate = new Date(payload.dataHoraSolicitada);
      const reason = String(payload.motivo || "").trim();
      assert(
        Number.isFinite(requestedDate.getTime()),
        "Informe a data e hora solicitadas.",
      );
      assert(reason, "Informe o motivo do ajuste.");
      const adjustment = await runtime.upsert("AjustesPonto", {
        AjustePontoID: uuid(),
        RegistroPontoID: record.RegistroPontoID,
        FuncionarioID: record.FuncionarioID,
        NomeFuncionario: record.NomeFuncionario,
        LojaID: record.LojaID,
        Data: record.Data,
        TipoMarcacao: record.TipoMarcacao,
        DataHoraOriginal: record.DataHora,
        DataHoraSolicitada: requestedDate.toISOString(),
        Motivo: reason,
        Status: "Pendente",
        SolicitadoPor: profile.Email,
        DataSolicitacao: nowIso(),
        DecididoPor: "",
        DataDecisao: "",
        ObservacaoDecisao: "",
        DataHoraAprovada: "",
      });
      createNotification({
        storeId: record.LojaID,
        subject: "Solicitação de ajuste de ponto",
        message: `${record.NomeFuncionario || "Colaborador"} solicitou ajuste no ponto de ${record.Data} (${record.TipoMarcacao}). Acesse para avaliar.`,
        type: "Ponto",
        relatedId: adjustment.AjustePontoID,
        severity: "info",
      }).catch(() => {});
      return success(adjustment, "Pedido de ajuste enviado.");
    },

    async decideTimeClockAdjustment(args) {
      const profile = await runtime.requireProfile();
      requireManager(profile);
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const adjustment = await runtime.getById(
        "AjustesPonto",
        payload.ajustePontoId,
      );
      assert(adjustment, "Pedido de ajuste não encontrado.");
      scopeRecord(profile, adjustment);
      assert(
        adjustment.Status === "Pendente",
        "Este pedido de ajuste já recebeu uma decisão.",
      );
      const approved =
        String(payload.decision || "").toLowerCase() === "aprovar";
      const approvedDate = approved
        ? new Date(payload.dataHoraAprovada || adjustment.DataHoraSolicitada)
        : null;
      if (approved) {
        assert(
          Number.isFinite(approvedDate.getTime()),
          "Informe uma data e hora válidas para a aprovação.",
        );
      }
      const decisionChanges = {
        Status: approved ? "Aprovado" : "Rejeitado",
        DecididoPor: profile.Email,
        DataDecisao: nowIso(),
        ObservacaoDecisao: String(payload.observacao || ""),
        DataHoraAprovada: approved ? approvedDate.toISOString() : "",
      };
      let updated;
      if (approved) {
        [updated] = await runtime.patchMany([
          {
            table: "AjustesPonto",
            id: adjustment.AjustePontoID,
            changes: decisionChanges,
          },
          {
            table: "RegistrosPonto",
            id: adjustment.RegistroPontoID,
            changes: {
              DataHora: decisionChanges.DataHoraAprovada,
              Data: todayIso(new Date(decisionChanges.DataHoraAprovada)),
              Ajustado: true,
              Observacoes: `Ajustado por ${profile.Email}: ${
                payload.observacao || ""
              }`,
            },
          },
        ]);
      } else {
        updated = await runtime.patch(
          "AjustesPonto",
          adjustment.AjustePontoID,
          decisionChanges,
        );
      }
      await audit(
        approved ? "Aprovar ajuste de ponto" : "Rejeitar ajuste de ponto",
        "Ponto",
        adjustment.AjustePontoID,
        { before: adjustment, after: updated },
      );
      createNotification({
        employeeId: adjustment.FuncionarioID,
        storeId: adjustment.LojaID,
        subject: approved ? "Ajuste de ponto aprovado" : "Ajuste de ponto rejeitado",
        message: approved
          ? `Seu ajuste de ponto para ${adjustment.Data} (${adjustment.TipoMarcacao}) foi aprovado!`
          : `Seu ajuste de ponto para ${adjustment.Data} foi rejeitado.${payload.observacao ? " Motivo: " + payload.observacao : ""}`,
        type: "Ponto",
        relatedId: adjustment.AjustePontoID,
        severity: approved ? "success" : "warning",
      }).catch(() => {});
      return success(
        { ...updated, message: approved ? "Ajuste aprovado." : "Pedido rejeitado." },
        approved ? "Ajuste aprovado." : "Pedido rejeitado.",
      );
    },

    async justifyMissedTimeClockDay(args) {
      const profile = await runtime.requireProfile();
      requireManager(profile);
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const employee = await runtime.getById(
        "Funcionarios",
        payload.funcionarioId,
      );
      assert(employee && asBoolean(employee.Ativo), "Funcionário não encontrado.");
      scopeRecord(profile, employee);
      const date = normalizedDateKey(payload.data);
      assert(/^\d{4}-\d{2}-\d{2}$/.test(date), "Informe uma data válida.");
      assert(date <= todayIso(), "Não é possível justificar uma data futura.");
      const type = String(payload.tipo || "").trim();
      assert(clockJustificationTypes.includes(type), "Tipo de justificativa inválido.");
      const observation = String(payload.observacao || "").trim();
      if (type === "Outros") {
        assert(observation.length >= 5, "Descreva o motivo em Outros.");
      }
      const records = await runtime.listPeriods(
        "RegistrosPonto",
        [date.slice(0, 7)],
        { profile },
      );
      assert(
        !records.some(
          (item) =>
            item.FuncionarioID === employee.FuncionarioID &&
            normalizedDateKey(item.Data) === date &&
            item.Status !== "Substituído",
        ),
        "Este dia possui marcações. Use o ajuste de ponto.",
      );
      const id = `${employee.FuncionarioID}__${date}`;
      const existing = await runtime.getById("JustificativasPonto", id);
      if (existing) scopeRecord(profile, existing);
      const saved = await runtime.upsert("JustificativasPonto", {
        ...(existing || {}),
        JustificativaPontoID: id,
        FuncionarioID: employee.FuncionarioID,
        NomeFuncionario: employee.Nome,
        LojaID: employee.LojaID,
        NomeLoja: employee.NomeLoja,
        Data: date,
        Tipo: type,
        Observacao: observation,
        Status: "Aprovada",
        DataCriacao: existing?.DataCriacao || nowIso(),
        DataAtualizacao: nowIso(),
        JustificadoPor: profile.Email,
      });
      await audit(
        existing ? "Atualizar justificativa de ponto" : "Justificar ausência de ponto",
        "Ponto",
        saved.JustificativaPontoID,
        { before: existing || null, after: saved },
      );
      return success(saved, "Dia justificado sem gerar saldo negativo.");
    },

    async generateMonthlyTimeClockSheet(args) {
      const values = dropClientToken(args);
      const filters = values[0] || {};
      const context = await clockContext(filters);
      const rows = context.days.map((item) => ({
        Funcionário: item.nome,
        Data: item.data,
        Entrada: item.entrada,
        "Saída intervalo": item.saidaIntervalo,
        "Retorno intervalo": item.retornoIntervalo,
        Saída: item.saida,
        Trabalhado: item.trabalhadoTexto,
        Saldo: item.saldoTexto,
        Justificativa: item.justificado
          ? `${item.justificativaTipo}${item.justificativaObservacao ? ` — ${item.justificativaObservacao}` : ""}`
          : "",
      }));
      const columns = Object.keys(rows[0] || { Funcionário: "", Data: "" });
      return success({
        sheetName: `Espelho-${context.month}`,
        url: csvDataUrl(rows, columns),
      });
    },

    async getMonthlyTimeClockMirrorData(args) {
      const values = dropClientToken(args);
      const filters = values[0] || {};
      const profile = await runtime.requireProfile();
      const isCollab = !isAdmin(profile) && !isManager(profile);
      const targetEmpId = isCollab
        ? profile.FuncionarioID
        : (filters.funcionarioId || profile.FuncionarioID);

      const context = await clockContext({
        ...filters,
        funcionarioId: targetEmpId,
      });

      const [employees, stores, records, schedules, timeOff, justifications, movements] =
        await Promise.all([
          runtime.list("Funcionarios", { profile }),
          runtime.list("Lojas", { profile }),
          isAdmin(profile) && targetEmpId && typeof runtime.listWhere === "function"
            ? runtime.listWhere("RegistrosPonto", "FuncionarioID", String(targetEmpId))
            : runtime.list("RegistrosPonto", { profile }),
          runtime.list("JornadasPonto", { profile }),
          runtime.list("Folgas", { profile }),
          runtime.list("JustificativasPonto", { profile }),
          runtime.list("BancoHorasMovimentos", { profile }),
        ]);

      const employee =
        employees.find((e) => String(e.FuncionarioID) === String(targetEmpId)) || {};
      const store =
        stores.find(
          (s) => String(s.LojaID) === String(employee.LojaID || profile.LojaID),
        ) || {};

      const accumResult = accumulatedHourBalance({
        employees: employee.FuncionarioID ? [employee] : employees,
        records,
        schedules,
        timeOff,
        justifications,
        movements,
        throughMonth: context.month,
        employeeId: String(targetEmpId),
      });

      const empAccum = accumResult.employees.find(
        (e) => String(e.FuncionarioID) === String(targetEmpId),
      );
      const saldoAcumuladoTexto = empAccum
        ? empAccum.saldoTexto
        : (context.summary?.saldoTexto || "0h 00min");
      const saldoAcumuladoMinutos = empAccum
        ? empAccum.saldoMinutos
        : (context.summary?.saldoMinutos || 0);

      let signatureInfo = {
        isSigned: false,
        status: "Pendente",
        dataAssinatura: "",
        codigoValidacao: "",
        hashDocumentoFinalSHA256: "",
        ultimoMotivoContestacao: "",
      };
      try {
        const docId = `ESPELHO_${context.month}_${targetEmpId}`;
        let existingDoc = await runtime.getById("Documentos", docId);

        const hasWorkedDays = (context.days || []).some(
          (item) => item.trabalhou || item.entrada || item.saida,
        );
        if (
          !existingDoc &&
          hasWorkedDays &&
          isClosedMirrorMonth(context.month) &&
          isEligibleMirrorEmployee(employee)
        ) {
          const [y, mNum] = context.month.split("-");
          const mNames = [
            "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
            "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"
          ];
          const mLabel = `${mNames[Number(mNum) - 1] || mNum} de ${y}`;
          const newDoc = {
            DocID: docId,
            DocumentoID: docId,
            Titulo: `Espelho de Ponto — ${mLabel}`,
            Tipo: "Espelho de Ponto",
            Descricao: `Espelho de ponto mensal referente a ${mLabel} disponível para conferência e assinatura eletrônica (Portaria 671 MTE).`,
            FuncionarioID: targetEmpId,
            NomeFuncionario: employee.Nome || profile.Nome || "Colaborador",
            CPFFuncionario: employee.CPF || "",
            CargoFuncionario: employee.Cargo || profile.Cargo || "",
            LojaID: employee.LojaID || profile.LojaID || "",
            NomeLoja: employee.NomeLoja || profile.NomeLoja || "",
            MesReferencia: context.month,
            Status: "Pendente",
            OrigemTipo: "ESPELHO_PONTO",
            DataEnvio: nowIso(),
            CriadoPor: "Fechamento Mensal Automático",
          };
          existingDoc = await runtime.upsert("Documentos", newDoc).catch(() => null);
        }

        if (existingDoc) {
          signatureInfo = {
            isSigned: existingDoc.Status === "Assinado",
            status: existingDoc.Status || "Pendente",
            dataAssinatura: existingDoc.DataAssinatura || "",
            codigoValidacao: existingDoc.CodigoValidacao || "",
            hashDocumentoFinalSHA256: existingDoc.HashDocumentoFinalSHA256 || "",
            ultimoMotivoContestacao: existingDoc.UltimoMotivoContestacao || "",
          };
        }
      } catch {
        // Tabela ou documento ainda não gravado
      }

      return success(
        {
          month: context.month,
          employee: {
            nome: employee.Nome || profile.Nome || "Colaborador",
            cpf: employee.CPF || "",
            cargo: employee.Cargo || profile.Cargo || "Colaborador",
            loja:
              store.NomeLoja ||
              employee.NomeLoja ||
              profile.NomeLoja ||
              "Grupo House 190",
            cnpj: store.CNPJ || "Grupo House 190",
            endereco: store.Morada
              ? `${store.Morada}, ${store.Cidade || ""}`
              : "Teixeira de Freitas - BA",
          },
          days: context.days.map((item) => ({
            data: item.data,
            entrada: item.entrada || "",
            saidaIntervalo: item.saidaIntervalo || "",
            retornoIntervalo: item.retornoIntervalo || "",
            saida: item.saida || "",
            trabalhado: item.trabalhadoTexto || "0h 00min",
            previsto: item.previstoTexto || "0h 00min",
            saldo: item.saldoTexto || "0h 00min",
            folga: item.folga,
            folgaFixa: item.folgaFixa,
            trabalhou: item.trabalhou,
            justificado: item.justificado,
            justificativa: item.justificativaTipo || "",
            observacao: item.justificativaObservacao || "",
          })),
          summary: {
            ...context.summary,
            saldoMesTexto: context.summary?.saldoTexto || "0h 00min",
            saldoMesMinutos: context.summary?.saldoMinutos || 0,
            saldoAcumuladoTexto,
            saldoAcumuladoMinutos,
          },
          signature: signatureInfo,
        },
        "Espelho de ponto apurado com sucesso.",
      );
    },

    /**
     * Assinatura Eletrônica e Contestação do Espelho de Ponto (Portaria MTP nº 671/2021)
     */
    async signMonthlyTimeClockMirror(args) {
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const profile = await runtime.requireProfile();
      const isCollab = !isAdmin(profile) && !isManager(profile);
      const month = String(payload.month || "").trim() || monthIso(todayIso());
      const targetEmpId = isCollab
        ? String(profile.FuncionarioID || "").trim()
        : String(payload.funcionarioId || profile.FuncionarioID || "").trim();

      assert(targetEmpId, "Funcionário não identificado.");
      assert(
        /^\d{4}-\d{2}$/.test(month),
        "Mês de referência inválido. Utilize o formato AAAA-MM.",
      );
      assert(
        isClosedMirrorMonth(month),
        "O espelho de ponto só pode ser assinado ou contestado após o encerramento do mês.",
      );

      const employees = await runtime.list("Funcionarios", { profile }).catch(() => []);
      const targetEmp =
        employees.find((e) => String(e.FuncionarioID || e.id || "") === targetEmpId) || {};
      const docId = `ESPELHO_${month}_${targetEmpId}`;

      // Caso de Contestação
      if (payload.contestar) {
        const motivo = String(payload.motivoContestacao || "").trim();
        assert(motivo.length >= 5, "Informe o motivo da contestação (mínimo 5 caracteres).");

        const record = {
          DocID: docId,
          DocumentoID: docId,
          Titulo: `Espelho de Ponto — ${month}`,
          Tipo: "Espelho de Ponto",
          Descricao: `Espelho de ponto mensal de ${month} contestado pelo colaborador.`,
          FuncionarioID: targetEmpId,
          NomeFuncionario: targetEmp.Nome || profile.Nome || "Colaborador",
          CPFFuncionario: targetEmp.CPF || "",
          CargoFuncionario: targetEmp.Cargo || "",
          LojaID: targetEmp.LojaID || profile.LojaID || "",
          MesReferencia: month,
          Status: "Contestado",
          UltimoMotivoContestacao: motivo,
          DataContestacao: nowIso(),
          DataEnvio: nowIso(),
          CriadoPor: profile.Email || profile.Nome || "Colaborador",
        };

        await runtime.upsert("Documentos", record);

        try {
          await createNotification({
            storeId: targetEmp.LojaID || profile.LojaID,
            type: "Ponto",
            subject: "Espelho de Ponto Contestado",
            message: `${targetEmp.Nome || profile.Nome} contestou a apuração do espelho de ponto de ${month}: "${motivo}".`,
            relatedId: docId,
          });
        } catch (err) {
          console.warn("Falha ao notificar contestação:", err);
        }

        return success(
          {
            status: "Contestado",
            motivo,
            documentoId: docId,
          },
          "Contestação registrada com sucesso. O gestor analisará os apontamentos.",
        );
      }

      // Caso de Assinatura Digital
      const rubrica = String(payload.rubricaBase64 || "").trim();
      assert(rubrica, "A rubrica manuscrita é obrigatória para a assinatura digital.");

      const signTime = nowIso();
      const timestampUtc = Date.now();
      const validationCode = `H190-${uuid().slice(0, 4).toUpperCase()}-${uuid().slice(4, 8).toUpperCase()}`;

      // Cálculo de integridade SHA-256 do espelho
      const summaryStr = JSON.stringify(payload.summary || {}) + `_${month}_${targetEmpId}_${signTime}`;
      const hashFinal = await sha256Hex(summaryStr);

      const docRecord = {
        DocID: docId,
        DocumentoID: docId,
        Titulo: `Espelho de Ponto — ${month}`,
        Tipo: "Espelho de Ponto",
        Descricao: `Espelho de ponto mensal de ${month} conferido e assinado digitalmente nos termos da Portaria MTP nº 671/2021.`,
        FuncionarioID: targetEmpId,
        NomeFuncionario: targetEmp.Nome || profile.Nome || "Colaborador",
        CPFFuncionario: targetEmp.CPF || "",
        CargoFuncionario: targetEmp.Cargo || "",
        LojaID: targetEmp.LojaID || profile.LojaID || "",
        MesReferencia: month,
        Status: "Assinado",
        OrigemTipo: "ESPELHO_PONTO",
        CodigoValidacao: validationCode,
        HashDocumentoFinalSHA256: hashFinal,
        DataAssinatura: signTime,
        DataEnvio: signTime,
        CriadoPor: profile.Email || profile.Nome || "Colaborador",
      };

      await runtime.upsert("Documentos", docRecord);

      const sigId = `ASS_${docId}`;
      const sigRecord = {
        AssinaturaID: sigId,
        DocumentoID: docId,
        FuncionarioID: targetEmpId,
        NomeSignatario: targetEmp.Nome || profile.Nome || "Colaborador",
        CPFSignatario: targetEmp.CPF || "",
        LojaID: targetEmp.LojaID || profile.LojaID || "",
        DataHoraAssinatura: signTime,
        TimestampUTC: timestampUtc,
        EnderecoIP: String(payload.enderecoIp || "Dispositivo Móvel"),
        DispositivoInfo: String(payload.dispositivoInfo || "Navegador Web / Mobile"),
        AssinaturaRubricaBase64: rubrica,
        HashDocumentoFinalSHA256: hashFinal,
        CodigoValidacao: validationCode,
      };

      await runtime.upsert("DocumentosAssinaturas", sigRecord);

      try {
        await createNotification({
          storeId: targetEmp.LojaID || profile.LojaID,
          type: "Ponto",
          subject: "Espelho de Ponto Assinado",
          message: `${targetEmp.Nome || profile.Nome} assinou digitalmente o espelho de ponto de ${month}.`,
          relatedId: docId,
        });
      } catch (err) {
        console.warn("Falha ao notificar assinatura:", err);
      }

      return success(
        {
          signed: true,
          status: "Assinado",
          codigoValidacao: validationCode,
          dataAssinatura: signTime,
          hashDocumentoFinalSHA256: hashFinal,
          documentoId: docId,
        },
        "Espelho de ponto assinado digitalmente com sucesso!",
      );
    },

    async corrigirEntradasDuplicadasPonto() {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const records = await runtime.list("RegistrosPonto", { profile });
      const first = new Map();
      let corrected = 0;
      const affected = new Set();
      for (const record of records
        .filter(
          (item) =>
            item.TipoMarcacao === "ENTRADA" &&
            item.Status !== "Substituído",
        )
        .sort(compareRecordsByDateTime)) {
        const key = `${record.FuncionarioID}|${record.Data}`;
        if (!first.has(key)) first.set(key, record);
        else {
          await runtime.patch("RegistrosPonto", record.RegistroPontoID, {
            Status: "Substituído",
            Ajustado: true,
            RegistroOriginalID: first.get(key).RegistroPontoID,
            Observacoes: "Entrada duplicada desconsiderada pela correção.",
          });
          corrected += 1;
          affected.add(key);
        }
      }
      return success({
        corrigidas: corrected,
        funcionariosAfetados: affected.size,
      });
    },

    async getHourBalanceOverviewWithSession(args) {
      const profile = await runtime.requireProfile();
      const values = dropClientToken(args);
      const filters = values[0] || {};
      const [employees, records, schedules, timeOff, justifications, movements] =
        await Promise.all([
          runtime.list("Funcionarios", { profile }),
          runtime.list("RegistrosPonto", { profile }),
          runtime.list("JornadasPonto", { profile }),
          runtime.list("Folgas", { profile }),
          runtime.list("JustificativasPonto", { profile }),
          runtime.list("BancoHorasMovimentos", { profile }),
        ]);
      const result = accumulatedHourBalance({
        employees,
        records,
        schedules,
        timeOff,
        justifications,
        movements,
        throughMonth: filters.month || monthIso(),
        employeeId: filters.funcionarioId || "",
      });
      // Para gestores e administradores, calcular também o saldo individual
      // do próprio usuário logado, para exibir no card "Meu saldo" do dashboard.
      if (!filters.funcionarioId && isManager(profile) && profile.FuncionarioID) {
        const selfResult = accumulatedHourBalance({
          employees,
          records,
          schedules,
          timeOff,
          justifications,
          movements,
          throughMonth: filters.month || monthIso(),
          employeeId: String(profile.FuncionarioID),
        });
        const selfEntry = (selfResult.employees || [])[0] || null;
        result.selfBalance = selfEntry
          ? {
              saldoMinutos: selfEntry.saldoMinutos,
              saldoTexto: selfEntry.saldoTexto,
              desde: selfEntry.desde || "",
            }
          : null;
      }
      return success(result);
    },

    async adjustHourBalanceWithSession(args) {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const employee = await runtime.getById(
        "Funcionarios",
        payload.funcionarioId || payload.FuncionarioID,
      );
      assert(employee, "Funcionário não encontrado.");
      const date = normalizedDateKey(payload.data || todayIso());
      const minutes = Math.trunc(Number(payload.minutos));
      const reason = String(payload.motivo || "").trim();
      const requestId = String(payload.requestId || "").trim();
      assert(
        /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= todayIso(),
        "Informe uma data válida, sem usar uma data futura.",
      );
      assert(
        Number.isFinite(minutes) && minutes !== 0 && Math.abs(minutes) <= 240 * 60,
        "Informe um ajuste entre -240h e +240h.",
      );
      assert(reason.length >= 5, "Explique o motivo do ajuste.");
      assert(
        /^[A-Za-z0-9_-]{16,100}$/.test(requestId),
        "Identificador do ajuste inválido. Atualize a página e tente novamente.",
      );
      const movement = await runtime.upsert("BancoHorasMovimentos", {
        // A mesma tentativa sempre usa a mesma chave. Se a resposta se perder
        // e o navegador reenviar, o Firebase substitui o registro em vez de
        // somar o ajuste outra vez.
        MovID: `ajuste-${requestId}`,
        RequestID: requestId,
        FuncionarioID: employee.FuncionarioID,
        NomeFuncionario: employee.Nome,
        LojaID: employee.LojaID || "",
        NomeLoja: employee.NomeLoja || "",
        Data: date,
        HorasTrabalhadas: 0,
        JornadaContratual: 0,
        SaldoMinutos: minutes,
        SaldoDia: minutes / 60,
        SaldoAcumulado: 0,
        Origem: "Ajuste manual do saldo de horas",
        Observacao: reason,
        DataCriacao: nowIso(),
        CriadoPor: profile.Email,
      });
      await audit(
        "Ajustar saldo de horas",
        "BancoHorasMovimentos",
        movement.MovID,
        { after: movement },
      );
      return success(movement, "Saldo de horas ajustado.");
    },

    async getIncompletePunchesWithSession(args) {
      const profile = await runtime.requireProfile();
      requireManager(profile);
      const values = dropClientToken(args);
      const filters = values[0] || {};
      const currentMonth = monthIso();
      const prevMonth = previousDateKey(todayIso()).slice(0, 7);
      const periods = new Set([currentMonth, prevMonth]);
      if (filters.month && /^\d{4}-\d{2}$/.test(filters.month)) {
        periods.add(filters.month);
      }
      const [employees, records, schedules] = await Promise.all([
        runtime.list("Funcionarios", { profile }),
        runtime.listPeriods("RegistrosPonto", [...periods], { profile }),
        runtime.list("JornadasPonto", { profile }),
      ]);
      const allowedEmployees = employees.filter((e) =>
        asBoolean(e.Ativo) &&
        (isAdmin(profile) ? true : String(e.LojaID || "") === String(profile.LojaID || "")),
      );
      const incomplete = findIncompletePunches(
        records,
        schedules,
        allowedEmployees,
        todayIso(),
      );
      return success({
        incompletos: incomplete,
        total: incomplete.length,
      });
    },

    async quickFixIncompletePunch(args) {
      const profile = await runtime.requireProfile();
      requireManager(profile);
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const employeeId = String(
        payload.funcionarioId || payload.FuncionarioID || "",
      ).trim();
      const employee = await runtime.getById("Funcionarios", employeeId);
      assert(employee, "Funcionário não encontrado.");
      scopeRecord(profile, employee);
      const date = normalizedDateKey(payload.data);
      assert(
        /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= todayIso(),
        "Informe uma data válida.",
      );
      const time = String(
        payload.horaSaida || payload.horario || "23:00",
      ).trim();
      assert(
        /^([01]\d|2[0-3]):[0-5]\d$/.test(time),
        "Informe um horário válido no formato HH:MM.",
      );
      let exitDate = date;
      const [exitH, exitM] = time.split(":").map(Number);
      const exitMinutes = exitH * 60 + exitM;
      try {
        const periodMonth = date.slice(0, 7);
        const monthRecords = await runtime.listPeriods("RegistrosPonto", [periodMonth], { profile });
        const entryRecord = (monthRecords || []).find(
          (r) =>
            String(r.FuncionarioID) === employeeId &&
            normalizedDateKey(r.Data) === date &&
            r.TipoMarcacao === "ENTRADA" &&
            r.Status !== "Substituído",
        );
        if (entryRecord && entryRecord.DataHora) {
          const entryParts = getLocalTimeParts(entryRecord.DataHora);
          if (entryParts && exitMinutes < entryParts.totalMinutes) {
            const nextDay = new Date(`${date}T12:00:00`);
            nextDay.setDate(nextDay.getDate() + 1);
            exitDate = todayIso(nextDay);
          }
        }
      } catch (_) {}
      const exitDateTime = `${exitDate}T${time}:00`;
      const observation = String(payload.observacao || "").trim();

      const record = {
        RegistroPontoID: uuid(),
        FuncionarioID: employee.FuncionarioID,
        NomeFuncionario: employee.Nome,
        EmailFuncionario: employee.Email,
        LojaID: employee.LojaID || "",
        NomeLoja: employee.NomeLoja || "",
        Data: date,
        TipoMarcacao: "SAIDA_FINAL",
        DataHora: exitDateTime,
        Latitude: 0,
        Longitude: 0,
        PrecisaoMetros: 0,
        DistanciaLojaMetros: 0,
        DentroRaio: true,
        Origem: "Ajuste rápido pelo gestor (saída esquecida)",
        SelfieStorage: "Nenhum",
        Status: "Válido",
        Observacoes:
          observation ||
          `Saída registrada pelo gestor ${profile.Email} por esquecimento de batida.`,
        Ajustado: true,
        RegistroOriginalID: "",
        DataCriacao: nowIso(),
        ForaHorario: false,
        CriadoPor: profile.Email,
        RequestID: uuid(),
      };

      const saved = await runtime.create("RegistrosPonto", record);
      await audit(
        "Ajuste rápido de saída esquecida",
        "RegistrosPonto",
        saved.RegistroPontoID,
        { after: saved },
      );

      return success(saved, "Saída registrada com sucesso.");
    },

    async settleOrConvertHourBalanceWithSession(args) {
      const profile = await runtime.requireProfile();
      requireManager(profile);
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const employeeId = String(
        payload.funcionarioId || payload.FuncionarioID || "",
      ).trim();
      const employee = await runtime.getById("Funcionarios", employeeId);
      assert(employee, "Funcionário não encontrado.");
      scopeRecord(profile, employee);
      const month = String(payload.month || monthIso()).slice(0, 7);
      assert(/^\d{4}-\d{2}$/.test(month), "Competência inválida.");
      const mode = String(payload.modo || "converter_folga");
      const minutes = Math.trunc(Number(payload.minutos || 0));
      assert(minutes > 0, "Informe uma quantidade de minutos maior que zero.");
      const reason = String(payload.motivo || "").trim();
      const requestId = String(payload.requestId || uuid()).trim();

      let resultFolgas = null;
      if (mode === "converter_folga") {
        const leaveUnits = Math.max(0.5, Number(payload.folgas || 1));
        const movementKey = `conversao-banco-${requestId}`;
        resultFolgas = await runtime.applyEmployeeLeaveBalance({
          employeeId: employee.FuncionarioID,
          movementKey,
          desiredDelta: leaveUnits,
          metadata: {
            Tipo: "Conversão de banco de horas em folga",
            Competencia: month,
            MinutosAbatidos: minutes,
          },
        });
        await runtime
          .upsert("MovimentosSaldoFolgas", {
            MovimentoID: movementKey,
            FuncionarioID: employee.FuncionarioID,
            NomeFuncionario: employee.Nome || "",
            LojaID: employee.LojaID || "",
            Tipo: "Conversão de banco de horas em folga",
            Competencia: month,
            Delta: leaveUnits,
            AjusteAplicado: leaveUnits,
            SaldoAntes: resultFolgas.balanceBefore,
            SaldoDepois: resultFolgas.balanceAfter,
            DataMovimento: nowIso(),
            CriadoPor: profile.Email,
            Status: "Aplicado",
          })
          .catch(() => {});
      }

      const bankMovement = await runtime.upsert("BancoHorasMovimentos", {
        MovID: `fechamento-${requestId}`,
        RequestID: requestId,
        FuncionarioID: employee.FuncionarioID,
        NomeFuncionario: employee.Nome,
        LojaID: employee.LojaID || "",
        NomeLoja: employee.NomeLoja || "",
        Data: todayIso(),
        HorasTrabalhadas: 0,
        JornadaContratual: 0,
        SaldoMinutos: -minutes,
        SaldoDia: -minutes / 60,
        SaldoAcumulado: 0,
        Origem:
          mode === "converter_folga"
            ? "Conversão em folga compensatória"
            : "Quitação de horas extras em folha",
        Observacao:
          reason ||
          (mode === "converter_folga"
            ? `Conversão de ${minutesText(minutes)} em folga(s) compensatória(s) da competência ${month}.`
            : `Quitação de ${minutesText(minutes)} em folha da competência ${month}.`),
        DataCriacao: nowIso(),
        CriadoPor: profile.Email,
      });

      await audit(
        mode === "converter_folga"
          ? "Converter banco em folga"
          : "Quitar banco de horas",
        "BancoHorasMovimentos",
        bankMovement.MovID,
        { after: bankMovement, folgas: resultFolgas },
      );

      return success(
        {
          banco: bankMovement,
          folgas: resultFolgas,
        },
        mode === "converter_folga"
          ? "Horas convertidas em folga compensatória com sucesso."
          : "Horas quitadas com sucesso.",
      );
    },

    async resetStoreBalancesWithSession(args) {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const storeId = String(payload.lojaId || payload.LojaID || "").trim();
      assert(storeId, "Selecione a loja para zerar os saldos.");
      let store = await runtime.getById("Lojas", storeId);
      if (!store) {
        const stores = await runtime.list("Lojas", { profile });
        store = stores.find(
          (s) =>
            String(s.LojaID || s.lojaId || s.id || s.Id || "") === storeId ||
            String(s.NomeLoja || s.nomeLoja || s.Nome || "").trim().toLowerCase() ===
              storeId.toLowerCase(),
        );
      }
      assert(store, "Loja não encontrada.");
      const mode = String(payload.modo || payload.tipo || "ambos").toLowerCase();
      const reason = String(payload.motivo || "").trim();
      assert(
        reason.length >= 4,
        "Informe o motivo/justificativa para zerar os saldos.",
      );

      const currentDay = todayIso();
      const currentMonth = currentDay.slice(0, 7);
      const targetMonth = /^\d{4}-\d{2}$/.test(
        String(payload.month || payload.mes || ""),
      )
        ? String(payload.month || payload.mes)
        : currentMonth;
      const movementDate =
        targetMonth < currentMonth ? lastDateOfMonth(targetMonth) : currentDay;

      const [employees, records, schedules, timeOff, justifications, movements] =
        await Promise.all([
          runtime.list("Funcionarios", { profile }),
          runtime.list("RegistrosPonto", { profile }),
          runtime.list("JornadasPonto", { profile }),
          runtime.list("Folgas", { profile }),
          runtime.list("JustificativasPonto", { profile }),
          runtime.list("BancoHorasMovimentos", { profile }),
        ]);

      const storeName = String(
        store.NomeLoja || store.nomeLoja || store.Nome || "",
      )
        .trim()
        .toLowerCase();
      const actualStoreId = String(store.LojaID || store.lojaId || storeId).trim();
      const storeEmployees = employees.filter((e) => {
        const empLojaId = String(e.LojaID || e.lojaId || "").trim();
        const empLoja = String(e.Loja || e.NomeLoja || "").trim().toLowerCase();
        return (
          (empLojaId && (empLojaId === storeId || empLojaId === actualStoreId)) ||
          (storeName && empLoja === storeName) ||
          (empLoja && (empLoja === storeId.toLowerCase() || empLoja === actualStoreId.toLowerCase()))
        );
      });
      assert(
        storeEmployees.length > 0,
        "Nenhum colaborador encontrado vinculado a esta loja.",
      );

      const resetBank = mode === "banco_horas" || mode === "ambos";
      const resetLeaves = mode === "saldo_folgas" || mode === "ambos";
      const results = [];
      const timestamp = nowIso();

      // Calcular o saldo acumulado exato de todos os colaboradores da loja
      const overview = accumulatedHourBalance({
        employees: storeEmployees,
        records,
        schedules,
        timeOff,
        justifications,
        movements,
        throughMonth: targetMonth,
        currentDate: currentDay,
      });

      const overviewByEmp = new Map(
        (overview.employees || []).map((e) => [String(e.FuncionarioID || ""), e]),
      );

      for (const employee of storeEmployees) {
        const empId = String(employee.FuncionarioID || "");
        const empName = employee.Nome || "Colaborador";

        let bankResetMinutes = 0;
        if (resetBank) {
          const empOverview = overviewByEmp.get(empId);
          const currentBalance = Number(empOverview?.saldoMinutos || 0);
          if (currentBalance !== 0) {
            bankResetMinutes = currentBalance;
            const requestId = uuid();
            const resetMovement = await runtime.upsert("BancoHorasMovimentos", {
              MovID: `reset-loja-${storeId}-${empId}-${Date.now()}`,
              RequestID: requestId,
              FuncionarioID: empId,
              NomeFuncionario: empName,
              LojaID: storeId,
              NomeLoja: store.NomeLoja || store.Nome || "",
              Data: movementDate,
              HorasTrabalhadas: 0,
              JornadaContratual: 0,
              SaldoMinutos: -currentBalance,
              SaldoDia: Number((-currentBalance / 60).toFixed(2)),
              SaldoAcumulado: 0,
              Origem: "Zerar saldos da loja pelo administrador",
              Observacao: `Zerar saldo da loja ${store.NomeLoja || storeId}: ${reason}`,
              DataCriacao: timestamp,
              CriadoPor: profile.Email,
            });
            await audit(
              "Zerar banco de horas da loja",
              "BancoHorasMovimentos",
              resetMovement.MovID,
              { after: resetMovement },
            );
          }
        }

        let leaveResetUnits = 0;
        if (resetLeaves) {
          const currentLeaves = Number(employee.SaldoFolgas || 0);
          if (currentLeaves !== 0) {
            leaveResetUnits = currentLeaves;
            const movementKey = `reset-folgas-loja-${storeId}-${empId}-${Date.now()}`;
            try {
              await runtime.applyEmployeeLeaveBalance({
                employeeId: empId,
                movementKey,
                desiredDelta: -currentLeaves,
                metadata: {
                  Tipo: "Zerar saldo de folgas da loja",
                  LojaID: storeId,
                  Motivo: reason,
                },
              });
            } catch (err) {
              console.warn("[resetStoreBalances] applyEmployeeLeaveBalance fallback:", err);
            }
            // Força a gravação direta do zeramento no cadastro do funcionário
            await runtime.patch("Funcionarios", empId, {
              SaldoFolgas: 0,
            });
            await runtime.upsert("MovimentosSaldoFolgas", {
              MovimentoID: movementKey,
              FuncionarioID: empId,
              NomeFuncionario: empName,
              LojaID: storeId,
              Tipo: "Zerar saldo de folgas da loja",
              Competencia: targetMonth,
              Data: movementDate,
              DataCriacao: timestamp,
              CriadoPor: profile.Email,
              Observacao: reason,
            });
          } else {
            await runtime.patch("Funcionarios", empId, {
              SaldoFolgas: 0,
            });
          }
        }

        results.push({
          FuncionarioID: empId,
          Nome: empName,
          minutosZerados: bankResetMinutes,
          folgasZeradas: leaveResetUnits,
        });
      }

      // Invalidar caches em memória para que todas as telas reflitam os saldos zerados
      runtime.invalidateTableCache("BancoHorasMovimentos");
      runtime.invalidateTableCache("Funcionarios");
      runtime.invalidateTableCache("MovimentosSaldoFolgas");
      runtime.invalidateTableCache("RegistrosPonto");

      await audit(
        "Zerar saldos da loja",
        "Lojas",
        storeId,
        {
          loja: store.NomeLoja || storeId,
          modo: mode,
          motivo: reason,
          totalFuncionarios: results.length,
        },
      );

      return success(
        {
          lojaId: storeId,
          nomeLoja: store.NomeLoja || store.Nome || storeId,
          modo: mode,
          totalFuncionarios: results.length,
          detalhes: results,
        },
        `Saldos da loja ${store.NomeLoja || storeId} zerados com sucesso para ${results.length} colaborador(es).`,
      );
    },

    async getLiveStorePresenceWithSession(args) {
      const profile = await runtime.requireProfile();
      const values = dropClientToken(args);
      const filters = values[0] || {};
      const targetStoreId = String(
        filters.storeId || filters.LojaID || profile.LojaID || "",
      );
      const currentDay = todayIso();
      const [employees, records, schedules, timeOff] = await Promise.all([
        runtime.list("Funcionarios", { profile }),
        runtime.listPeriods("RegistrosPonto", [currentDay.slice(0, 7)], {
          profile,
        }),
        runtime.list("JornadasPonto", { profile }),
        runtime.list("Folgas", { profile }),
      ]);
      let allowedEmployees = employees.filter((e) => asBoolean(e.Ativo));
      if (!isAdmin(profile) && targetStoreId) {
        allowedEmployees = allowedEmployees.filter(
          (e) => String(e.LojaID || "") === targetStoreId,
        );
      } else if (targetStoreId) {
        allowedEmployees = allowedEmployees.filter(
          (e) => String(e.LojaID || "") === targetStoreId,
        );
      }
      return success(
        calculateLivePresence(
          allowedEmployees,
          records,
          schedules,
          timeOff,
          new Date(),
        ),
      );
    },

    /**
     * Geração Automática Mensal de Espelhos de Ponto (Portaria 671 MTE)
     * Varre todos os colaboradores que tiveram atividade no mês e gera os espelhos pendentes em lote.
     */
    async generateMonthlyTimeClockBatchDocuments(args) {
      const values = dropClientToken(args);
      const filters = values[0] || {};
      const profile = await runtime.requireProfile();

      // Mês padrão: mês anterior (se hoje for novembro/2026 -> gera para outubro/2026)
      const d = new Date();
      d.setDate(0);
      const defaultPrevMonth = todayIso(d).slice(0, 7);
      const targetMonth = String(filters.month || filters.mes || defaultPrevMonth).slice(0, 7);
      assert(/^\d{4}-\d{2}$/.test(targetMonth), "Competência inválida.");
      assert(
        isClosedMirrorMonth(targetMonth),
        "O fechamento mensal de espelhos só pode ser gerado para meses já encerrados.",
      );

      const [employees, allRecords, allDocs] = await Promise.all([
        runtime.list("Funcionarios", { profile }).catch(() => []),
        runtime.listPeriods("RegistrosPonto", [targetMonth], { profile }).catch(() => []),
        runtime.list("Documentos", { profile }).catch(() => []),
      ]);

      const [y, mNum] = targetMonth.split("-");
      const mNames = [
        "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
        "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"
      ];
      const mLabel = `${mNames[Number(mNum) - 1] || mNum} de ${y}`;

      const activeEmployees = employees.filter((e) =>
        isAdmin(profile) ? true : String(e.LojaID || "") === String(profile.LojaID || "")
      );

      // Mapear quem teve batidas no mês
      const workedEmpIds = new Set();
      allRecords.forEach((r) => {
        if (r.FuncionarioID && r.Status !== "Substituído") {
          workedEmpIds.add(String(r.FuncionarioID));
        }
      });

      // Mapear documentos de espelho já existentes
      const existingDocIds = new Set(
        allDocs
          .filter((d) => d.OrigemTipo === "ESPELHO_PONTO" || String(d.DocID || d.DocumentoID || "").startsWith(`ESPELHO_${targetMonth}_`))
          .map((d) => String(d.DocID || d.DocumentoID))
      );

      const created = [];
      const skipped = [];

      for (const emp of activeEmployees) {
        const empId = String(emp.FuncionarioID || emp.id || "").trim();
        if (!empId || !isEligibleMirrorEmployee(emp)) continue;

        const docId = `ESPELHO_${targetMonth}_${empId}`;
        if (existingDocIds.has(docId)) {
          skipped.push({ empId, nome: emp.Nome, motivo: "Espelho já existe" });
          continue;
        }

        // Gera espelho apenas para quem realmente teve batidas registradas no mês encerrado
        const hasWorked = workedEmpIds.has(empId);
        if (!hasWorked) {
          skipped.push({ empId, nome: emp.Nome, motivo: "Sem batidas no mês" });
          continue;
        }

        const newDoc = {
          DocID: docId,
          DocumentoID: docId,
          Titulo: `Espelho de Ponto — ${mLabel}`,
          Tipo: "Espelho de Ponto",
          Descricao: `Espelho de ponto mensal referente a ${mLabel} disponível para conferência e assinatura eletrônica (Portaria 671 MTE).`,
          FuncionarioID: empId,
          NomeFuncionario: emp.Nome || "Colaborador",
          CPFFuncionario: emp.CPF || "",
          CargoFuncionario: emp.Cargo || "Colaborador",
          LojaID: emp.LojaID || profile.LojaID || "",
          NomeLoja: emp.NomeLoja || profile.NomeLoja || "Grupo House 190",
          MesReferencia: targetMonth,
          Status: "Pendente",
          OrigemTipo: "ESPELHO_PONTO",
          DataEnvio: nowIso(),
          CriadoPor: "Fechamento Mensal Automático",
        };

        try {
          const savedDoc = await runtime.upsert("Documentos", newDoc);
          created.push(savedDoc);

          // Cria notificação interna para o colaborador
          void createNotification({
            employeeId: empId,
            email: emp.Email || "",
            storeId: emp.LojaID || profile.LojaID || "",
            subject: `Espelho de Ponto Disponível — ${mLabel}`,
            message: `Olá, ${emp.Nome}! Seu espelho de ponto referente a ${mLabel} aguarda sua conferência e assinatura.`,
            type: "Documento",
            relatedId: docId,
          }).catch(() => {});

          // Disparo proativo no WhatsApp se o colaborador tiver telefone
          const phone = emp.Telefone || emp.WhatsApp || emp.Celular;
          if (phone) {
            void runtime.invoke?.("generateWhatsAppNotificationMessage", [{
              funcionarioId: empId,
              tipo: "ESPELHO_PONTO",
              docId,
              mesReferencia: targetMonth,
            }]).catch(() => {});
          }
        } catch (err) {
          console.warn(`[espelho-mensal] Falha ao criar espelho para ${empId}:`, err?.message || err);
        }
      }

      return success({
        mesReferencia: targetMonth,
        mesRotulo: mLabel,
        totalElegiveis: activeEmployees.length,
        gerados: created.length,
        jaExistentes: skipped.length,
        detalhesCriados: created.map((d) => ({ id: d.DocumentoID, nome: d.NomeFuncionario })),
      }, `${created.length} espelho(s) de ponto de ${mLabel} gerado(s) com sucesso para assinatura.`);
    },
  };
}

export const calculateLivePresence = (
  employees = [],
  records = [],
  schedules = [],
  timeOff = [],
  now = new Date(),
) => {
  const currentDay = todayIso(now);
  const nowTs = now.getTime();
  const validRecords = records.filter(
    (item) =>
      item.FuncionarioID &&
      item.Status !== "Substituído" &&
      normalizedDateKey(item.Data || item.DataHora) === currentDay,
  );

  const byEmployee = new Map();
  validRecords.forEach((r) => {
    const list = byEmployee.get(String(r.FuncionarioID)) || [];
    list.push(r);
    byEmployee.set(String(r.FuncionarioID), list);
  });

  const presenceList = [];
  employees.forEach((emp) => {
    if (!asBoolean(emp.Ativo)) return;
    const empId = String(emp.FuncionarioID);
    const rows = (byEmployee.get(empId) || []).sort(compareRecordsByDateTime);
    const approvedOff = timeOff.find(
      (item) =>
        item.FuncionarioID === emp.FuncionarioID &&
        ["Aprovada", "Concluída"].includes(item.Status) &&
        normalizedDateKey(item.DataInicio) <= currentDay &&
        normalizedDateKey(item.DataFim || item.DataInicio) >= currentDay,
    );
    const fixedOff =
      !approvedOff && isFixedOffForDate(emp, currentDay, timeOff);
    const sched = scheduleFor(schedules, empId, currentDay);

    let status = "ausente";
    let statusLabel = "Sem jornada cadastrada";
    if (sched) {
      const expectedEntry = clockMinutes(sched.HoraEntrada);
      const currentMinutes = now.getHours() * 60 + now.getMinutes();
      statusLabel = expectedEntry !== null && currentMinutes < expectedEntry
        ? "Aguardando entrada" : "Sem registro de entrada";
    }
    let entryTime = "";
    let lastPunchType = "";
    let lastPunchTime = "";
    let elapsedMinutes = 0;
    let alertLevel = "normal";
    let alertMessage = "";

    if (approvedOff || fixedOff) {
      status = "folga";
      statusLabel = approvedOff ? "De folga" : "Folga fixa";
    }

    if (rows.length > 0) {
      const entry = rows.find((r) => r.TipoMarcacao === "ENTRADA");
      const last = rows[rows.length - 1];
      lastPunchType = last.TipoMarcacao;
      lastPunchTime = timeValue(last.DataHora);
      if (entry) entryTime = timeValue(entry.DataHora);

      if (lastPunchType === "SAIDA_FINAL") {
        status = "concluido";
        statusLabel = "Turno encerrado";
      } else if (lastPunchType === "SAIDA_INTERVALO") {
        status = "intervalo";
        statusLabel = "Em intervalo";
      } else {
        status = "trabalhando";
        statusLabel = "Trabalhando agora";

        if (entry?.DataHora) {
          const entryTs = new Date(entry.DataHora).getTime();
          const breakOut = rows.find(
            (r) => r.TipoMarcacao === "SAIDA_INTERVALO",
          );
          const breakIn = rows.find(
            (r) => r.TipoMarcacao === "RETORNO_INTERVALO",
          );
          let breakDuration = 0;
          if (breakOut && breakIn) {
            breakDuration = exactMinutesBetween(
              breakOut.DataHora,
              breakIn.DataHora,
            );
          }
          if (Number.isFinite(entryTs) && nowTs >= entryTs) {
            elapsedMinutes = Math.max(
              0,
              Math.round((nowTs - entryTs) / 60000) - breakDuration,
            );
          }

          // Limiares baseados na jornada real do funcionário.
          // "Hora extra" = jornada prevista + 30min de tolerância.
          // "Limite excessivo" = limiar fixo de revisão (12h brutas).
          const expectedShiftMinutes = sched
            ? scheduleExpectedMinutes(sched)
            : 8 * 60;
          const overtimeThreshold = expectedShiftMinutes + 30;
          const dangerThreshold = MAX_DAILY_WORK_MINUTES; // 12 * 60

          if (elapsedMinutes >= dangerThreshold) {
            alertLevel = "danger";
            alertMessage = `🚨 ${minutesText(elapsedMinutes)} em turno (Limite excessivo)`;
          } else if (elapsedMinutes >= overtimeThreshold) {
            alertLevel = "warning";
            alertMessage = `⚠️ ${minutesText(elapsedMinutes)} em turno (Hora extra)`;
          }
        }
      }
    }

    const empName =
      emp.Nome ||
      emp.nome ||
      emp.NomeFuncionario ||
      emp.nomeFuncionario ||
      emp.NomeCompleto ||
      emp.nomeCompleto ||
      emp["Nome Completo"] ||
      emp.Funcionario ||
      emp.funcionario ||
      rows[0]?.NomeFuncionario ||
      rows[0]?.Nome ||
      rows[0]?.nomeFuncionario ||
      "";

    presenceList.push({
      FuncionarioID: emp.FuncionarioID || emp.funcionarioId || emp.id || "",
      Nome: empName,
      Cargo: emp.Cargo || emp.cargo || "Equipe",
      LojaID: emp.LojaID || emp.lojaId || "",
      NomeLoja: emp.NomeLoja || emp.nomeLoja || "",
      status,
      statusLabel,
      entryTime,
      lastPunchType,
      lastPunchTime,
      elapsedMinutes,
      elapsedTexto: elapsedMinutes > 0 ? minutesText(elapsedMinutes) : "",
      alertLevel,
      alertMessage,
      horarioEscala: formatScheduleTime(sched),
      breakReturnTime: status === "intervalo" && Number(sched?.DuracaoIntervaloMinutos) > 0 && Number.isFinite(new Date(rows[rows.length - 1].DataHora).getTime())
        ? timeValue(new Date(new Date(rows[rows.length - 1].DataHora).getTime() + Number(sched.DuracaoIntervaloMinutos) * 60000).toISOString()) : "",
    });
  });

  const order = {
    trabalhando: 0,
    intervalo: 1,
    concluido: 2,
    ausente: 3,
    folga: 4,
  };
  presenceList.sort((a, b) => {
    const diff = (order[a.status] ?? 99) - (order[b.status] ?? 99);
    if (diff !== 0) return diff;
    return (b.elapsedMinutes || 0) - (a.elapsedMinutes || 0);
  });

  const totals = {
    trabalhando: presenceList.filter((p) => p.status === "trabalhando").length,
    intervalo: presenceList.filter((p) => p.status === "intervalo").length,
    concluido: presenceList.filter((p) => p.status === "concluido").length,
    ausente: presenceList.filter((p) => p.status === "ausente").length,
    folga: presenceList.filter((p) => p.status === "folga").length,
    alertas: presenceList.filter((p) => p.alertLevel !== "normal").length,
    total: presenceList.length,
  };

  return {
    date: currentDay,
    presence: presenceList,
    totals,
  };
};

export const findIncompletePunches = (
  records = [],
  schedules = [],
  employees = [],
  currentDay = todayIso(),
) => {
  const employeeMap = new Map(
    employees.map((e) => [String(e.FuncionarioID || ""), e]),
  );
  const validRecords = records.filter(
    (item) =>
      item.FuncionarioID &&
      item.Status !== "Substituído" &&
      normalizedDateKey(item.Data || item.DataHora) < currentDay,
  );
  const byEmployeeDate = new Map();
  validRecords.forEach((record) => {
    const date = normalizedDateKey(record.Data || record.DataHora);
    const key = `${record.FuncionarioID}|${date}`;
    const list = byEmployeeDate.get(key) || [];
    list.push(record);
    byEmployeeDate.set(key, list);
  });

  const incomplete = [];
  for (const [key, rows] of byEmployeeDate.entries()) {
    const [empId, date] = key.split("|");
    const emp = employeeMap.get(empId);
    if (!emp || !asBoolean(emp.Ativo)) continue;
    const sorted = rows.sort(compareRecordsByDateTime);
    const sched = scheduleFor(schedules, empId, date);
    const hasEntry = sorted.some((r) => r.TipoMarcacao === "ENTRADA");
    const hasExit = sorted.some((r) => r.TipoMarcacao === "SAIDA_FINAL");
    const hasBreakOut = sorted.some(
      (r) => r.TipoMarcacao === "SAIDA_INTERVALO",
    );
    const hasBreakIn = sorted.some(
      (r) => r.TipoMarcacao === "RETORNO_INTERVALO",
    );
    const noBreak = sorted.some((r) => r.TipoMarcacao === "SEM_DESCANSO");
    const middleRequired =
      Number(sched?.DuracaoIntervaloMinutos || 0) > 0 ||
      asBoolean(sched?.HorarioFlexivelDoisTurnos);
    const complete =
      hasEntry &&
      hasExit &&
      (!middleRequired || noBreak || (hasBreakOut && hasBreakIn));
    if (!complete) {
      const entry = sorted.find((r) => r.TipoMarcacao === "ENTRADA");
      const last = sorted[sorted.length - 1];
      const suggestedExit = calculateSuggestedExit(
        sched,
        entry?.DataHora || last?.DataHora,
      );
      const empName =
        emp.Nome ||
        emp.nome ||
        emp.NomeFuncionario ||
        emp.nomeFuncionario ||
        emp.NomeCompleto ||
        emp.nomeCompleto ||
        emp["Nome Completo"] ||
        emp.Funcionario ||
        emp.funcionario ||
        entry?.NomeFuncionario ||
        rows[0]?.NomeFuncionario ||
        rows[0]?.Nome ||
        "Colaborador";
      const storeName =
        emp.NomeLoja ||
        emp.nomeLoja ||
        entry?.NomeLoja ||
        rows[0]?.NomeLoja ||
        "";
      incomplete.push({
        FuncionarioID: emp.FuncionarioID,
        NomeFuncionario: empName,
        LojaID: emp.LojaID || "",
        NomeLoja: storeName,
        Data: date,
        DataBR: date.split("-").reverse().join("/"),
        EntradaDataHora: entry?.DataHora || "",
        EntradaTexto: entry ? timeValue(entry.DataHora) : "Não registrada",
        UltimaMarcacao: last.TipoMarcacao,
        UltimaMarcacaoTexto: timeValue(last.DataHora),
        HorarioSugeridoSaida: suggestedExit,
        SugestaoDataHora: `${date}T${suggestedExit}:00`,
      });
    }
  }
  return incomplete.sort((a, b) => b.Data.localeCompare(a.Data));
};

export {
  accumulatedHourBalance,
  balanceDays,
  clockContext,
  dayBalanceState,
  dayMetrics,
  describePendingDay,
  firstPunchDatesByEmployee,
  fixedOffDaysForDate,
  fixedOffWeekdayIndexes,
  isClosedMirrorMonth,
  isEligibleMirrorEmployee,
  isScheduledWorkday,
  operationalDayFor,
  nextClockActionAfterSave,
  scheduleExpectedMinutes,
};
