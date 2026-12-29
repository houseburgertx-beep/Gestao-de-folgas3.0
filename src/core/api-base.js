import { requestWorker } from "./worker-client.js";
import { APP, PERMISSIONS } from "./constants.js";
import { isPermissionDenied, runtime } from "./runtime.js";
import {
  asBoolean,
  assert,
  csvDataUrl,
  dateRange,
  normalizeEmail,
  nowIso,
  sha256Hex,
  todayIso,
  uuid,
} from "./utils.js";

export const success = (data, message = "") => ({
  success: true,
  message,
  data,
});

export const sessionUser = (profile) => ({
  id: profile.FuncionarioID || profile.UsuarioID,
  usuarioId: profile.UsuarioID,
  funcionarioId: profile.FuncionarioID || "",
  nome: profile.Nome || "",
  email: profile.Email || "",
  perfil: profile.Perfil || "",
  lojaId: profile.LojaID || "",
  nomeLoja: profile.NomeLoja || "",
  cargo: profile.Cargo || "",
  fotoPerfil: "",
  ativo: asBoolean(profile.Ativo),
  UsuarioID: profile.UsuarioID,
  FuncionarioID: profile.FuncionarioID || "",
  Nome: profile.Nome || "",
  Email: profile.Email || "",
  Perfil: profile.Perfil || "",
  LojaID: profile.LojaID || "",
  NomeLoja: profile.NomeLoja || "",
  Cargo: profile.Cargo || "",
  Ativo: asBoolean(profile.Ativo),
  GoogleLinked: asBoolean(profile.GoogleLinked),
  googleLinked: asBoolean(profile.GoogleLinked),
  PoliticaPrivacidadeCiente: asBoolean(profile.PoliticaPrivacidadeCiente),
  politicaPrivacidadeCiente: asBoolean(profile.PoliticaPrivacidadeCiente),
  PoliticaPrivacidadeData: profile.PoliticaPrivacidadeData || "",
  PoliticaPrivacidadeVersao: profile.PoliticaPrivacidadeVersao || "",
  PoliticaPrivacidadeAssinatura: profile.PoliticaPrivacidadeAssinatura || "",
});

const dropClientToken = (args) => {
  const values = Array.isArray(args) ? [...args] : [];
  if (
    typeof values[0] === "string" &&
    (values[0].split(".").length === 3 || values[0].length > 80)
  ) {
    values.shift();
  }
  return values;
};

const role = (profile) => String(profile?.Perfil || "").toLowerCase();
const isAdmin = (profile) =>
  role(profile).includes("admin") ||
  role(profile).includes("diretor") ||
  role(profile).includes("financeir");
const isManager = (profile) =>
  isAdmin(profile) ||
  role(profile).includes("respons") ||
  role(profile).includes("gerente");

const extractYearMonth = (value) => {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const iso = raw.match(/^(\d{4}-\d{2})/);
  if (iso) return iso[1];
  const br = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (br) return `${br[3]}-${br[2]}`;
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString().slice(0, 7);
  return "";
};

export const isMonthlyLeaveEmployeeEligible = (employee, month = "") => {
  const activeValue = employee?.Ativo ?? employee?.ativo;
  const status = String(
    activeValue ?? employee?.Status ?? employee?.status ?? "",
  )
    .trim()
    .toLowerCase();
  const explicitlyInactive =
    activeValue === false ||
    activeValue === 0 ||
    ["false", "0", "não", "nao", "inativo", "inactive", "desligado"].includes(
      status,
    );
  if (!employee?.FuncionarioID || explicitlyInactive) return false;
  const targetMonth = /^\d{4}-\d{2}$/.test(String(month || ""))
    ? String(month)
    : "";
  if (targetMonth) {
    // Colaborador criado ou admitido no mês corrente (ou futuro) só ganha folga extra
    // na virada do mês seguinte — nunca no ato do cadastro ou primeiro login.
    const createdMonth = extractYearMonth(
      employee.DataCriacao || employee.dataCriacao,
    );
    if (createdMonth && createdMonth >= targetMonth) return false;
    const admittedMonth = extractYearMonth(
      employee.DataAdmissao || employee.dataAdmissao,
    );
    if (admittedMonth && admittedMonth >= targetMonth) return false;
  }
  return true;
};

const isActiveEmployee = (employee) =>
  isMonthlyLeaveEmployeeEligible(employee);

const requireAdmin = (profile) =>
  assert(isAdmin(profile), "Somente o Administrador pode executar esta ação.");

const requireManager = (profile) =>
  assert(
    isManager(profile),
    "Esta ação exige perfil de responsável ou administrador.",
  );

const scopeRecord = (profile, record) => {
  if (isAdmin(profile)) return true;
  if (isManager(profile)) {
    assert(
      !record?.LojaID ||
        String(record.LojaID) === String(profile.LojaID || ""),
      "Este perfil só pode operar dados da própria loja.",
    );
    return true;
  }
  assert(
    !record?.FuncionarioID ||
      String(record.FuncionarioID) === String(profile.FuncionarioID || ""),
    "O funcionário só pode operar os próprios registros.",
  );
  return true;
};

export const timeOffBalanceUnits = (record = {}) => {
  if (record.DescontarSaldo === false || record.FeriasID) return 0;
  const type = String(record.TipoFolga || "Folga").toLowerCase();
  const debitTypes = [
    "férias",
    "ferias",
    "licença",
    "licenca",
    "banco de horas",
    "outro",
  ];
  if (!type.includes("folga") && !debitTypes.includes(type.trim())) return 0;
  const start = String(record.DataInicio || "");
  const end = String(record.DataFim || start);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(start) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(end) ||
    end < start
  ) {
    return 0;
  }
  const replacedFixedDate = String(
    record.FolgaFixaSubstituidaData || record.folgaFixaSubstituidaData || "",
  )
    .trim()
    .slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(replacedFixedDate) && start === end) {
    return 0;
  }
  const period = String(record.Periodo || "Dia inteiro").toLowerCase();
  const fraction =
    type.includes("meia") ||
    period.includes("manhã") ||
    period.includes("manha") ||
    period.includes("tarde") ||
    period.includes("personalizado")
      ? 0.5
      : 1;
  return Math.round(dateRange(start, end).length * fraction * 100) / 100;
};

const saveLeaveBalanceMovement = async ({
  movementId,
  employee,
  type,
  competence,
  referenceId,
  result,
  actor,
}) => {
  if (!result?.applied) return;
  await runtime
    .upsert("MovimentosSaldoFolgas", {
      MovimentoID: movementId,
      FuncionarioID: employee.FuncionarioID,
      NomeFuncionario: employee.Nome || "",
      LojaID: employee.LojaID || "",
      Tipo: type,
      Competencia: competence || "",
      ReferenciaID: referenceId || "",
      Delta: result.desiredDelta,
      AjusteAplicado: result.adjustment,
      SaldoAntes: result.balanceBefore,
      SaldoDepois: result.balanceAfter,
      DataMovimento: result.appliedAt || nowIso(),
      CriadoPor: actor?.Email || "",
      Status: "Aplicado",
    })
    .catch((error) =>
      console.warn("Histórico do saldo de folgas não gravado:", error.message),
    );
};

const applyMonthlyLeaveCredit = async (
  employee,
  profile,
  month,
  storageKey = "",
) => {
  const movementId = `credito-mensal-${employee.FuncionarioID}-${month}`;
  if (
    Number(employee.SaldoFolgasLancamentos?.[movementId]?.Delta || 0) === 1
  ) {
    return {
      applied: false,
      adjustment: 0,
      balanceBefore: Number(employee.SaldoFolgas || 0),
      balanceAfter: Number(employee.SaldoFolgas || 0),
      desiredDelta: 1,
    };
  }
  const result = await runtime.applyEmployeeLeaveBalance({
    employeeId: employee.FuncionarioID,
    storageKey,
    movementKey: movementId,
    desiredDelta: 1,
    metadata: {
      Tipo: "Crédito mensal da quinta folga",
      Competencia: month,
    },
  });
  await saveLeaveBalanceMovement({
    movementId,
    employee,
    type: "Crédito mensal da quinta folga",
    competence: month,
    result,
    actor: profile,
  });
  return result;
};

const monthlyLeaveRewardReceiptId = (employeeId, month) =>
  `folga-extra-aviso-v3-${month}__${employeeId}`;

const monthlyLeaveRewardNoticeId = (employeeId, month) =>
  `notificacao-folga-extra-v3-${month}__${employeeId}`;

const holidayLeaveCreditMovementId = (employeeId, holidayId) =>
  `credito-feriado-${holidayId}-${employeeId}`;

const holidayLeaveRewardReceiptBaseId = (holidayId) =>
  `feriado-aviso-v1-${holidayId}`;

const holidayLeaveRewardReceiptId = (employeeId, holidayId) =>
  `${holidayLeaveRewardReceiptBaseId(holidayId)}__${employeeId}`;

const holidayLeaveRewardNoticeId = (employeeId, holidayId) =>
  `notificacao-feriado-v1-${holidayId}__${employeeId}`;

const holidayDateText = (value) => {
  const date = String(value || "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? date.split("-").reverse().join("/")
    : date;
};

const createMonthlyLeaveRewardNotice = async (employee, profile, month) =>
  runtime.create("Notificacoes", {
    NotificacaoID: monthlyLeaveRewardNoticeId(employee.FuncionarioID, month),
    Destinatario: normalizeEmail(employee.Email),
    DestinatarioID: employee.FuncionarioID,
    LojaID: employee.LojaID || profile.LojaID || "",
    Assunto: "Folga extra na área! 🎉",
    Mensagem:
      "Você recebeu +1 folga neste mês. Ela já está disponível no seu saldo.",
    Tipo: "Folga extra mensal",
    Status: "Pendente",
    DataCriacao: nowIso(),
    DataEnvio: nowIso(),
    DataLeitura: "",
    LidoPor: "",
    Canal: "Aplicação",
    TentativasEnvio: 0,
    LinkAcao: "dashboard",
    Erro: "",
    RegistoRelacionadoID: `credito-mensal-${employee.FuncionarioID}-${month}`,
    Competencia: month,
  });

const applyHolidayLeaveCredit = async (employee, holiday, profile) => {
  const movementId = holidayLeaveCreditMovementId(
    employee.FuncionarioID,
    holiday.FeriadoID,
  );
  if (
    Number(employee.SaldoFolgasLancamentos?.[movementId]?.Delta || 0) === 1
  ) {
    return {
      applied: false,
      adjustment: 0,
      balanceBefore: Number(employee.SaldoFolgas || 0),
      balanceAfter: Number(employee.SaldoFolgas || 0),
      desiredDelta: 1,
    };
  }
  const result = await runtime.applyEmployeeLeaveBalance({
    employeeId: employee.FuncionarioID,
    movementKey: movementId,
    desiredDelta: 1,
    metadata: {
      Tipo: "Crédito por feriado",
      FeriadoID: holiday.FeriadoID,
      NomeFeriado: holiday.NomeFeriado || "Feriado",
      DataFeriado: holiday.Data || "",
    },
  });
  await saveLeaveBalanceMovement({
    movementId,
    employee,
    type: `Crédito por feriado: ${holiday.NomeFeriado || "Feriado"}`,
    competence: String(holiday.Data || "").slice(0, 7),
    referenceId: holiday.FeriadoID,
    result,
    actor: profile,
  });
  return result;
};

const createHolidayLeaveRewardNotice = async (employee, holiday) => {
  const name = String(holiday.NomeFeriado || "Novo feriado").trim();
  const date = holidayDateText(holiday.Data);
  return runtime.create("Notificacoes", {
    NotificacaoID: holidayLeaveRewardNoticeId(
      employee.FuncionarioID,
      holiday.FeriadoID,
    ),
    Destinatario: normalizeEmail(employee.Email),
    DestinatarioID: employee.FuncionarioID,
    LojaID: employee.LojaID || "",
    Assunto: `Feriado cadastrado: ${name} 🎉`,
    Mensagem: `${name}, em ${date}, gerou +1 folga. Ela já está disponível no seu saldo.`,
    Tipo: "Folga extra de feriado",
    Status: "Pendente",
    DataCriacao: nowIso(),
    DataEnvio: nowIso(),
    DataLeitura: "",
    LidoPor: "",
    Canal: "Aplicação",
    TentativasEnvio: 0,
    LinkAcao: "dashboard",
    Erro: "",
    RegistoRelacionadoID: holiday.FeriadoID,
    FeriadoID: holiday.FeriadoID,
    NomeFeriado: name,
    DataFeriado: holiday.Data || "",
  });
};

const ensureHolidayLeaveCredits = async (profile, holiday, employees) => {
  const eligible = holiday.Ativo === false
    ? []
    : employees.filter(isActiveEmployee);
  const existingNoticeIds = new Set(
    (await runtime.list("Notificacoes", { profile }).catch(() => []))
      .map((notice) => String(notice.NotificacaoID || "")),
  );
  const results = await Promise.all(
    eligible.map(async (employee) => {
      let creditResult;
      try {
        creditResult = await applyHolidayLeaveCredit(employee, holiday, profile);
      } catch (error) {
        console.warn(
          `Crédito do feriado não aplicado para ${employee.FuncionarioID}:`,
          error.message,
        );
        return {
          applied: false,
          confirmed: false,
          failed: true,
          noticeCreated: false,
          noticeFailed: false,
        };
      }

      let noticeCreated = false;
      let noticeFailed = false;
      try {
        const noticeId = holidayLeaveRewardNoticeId(
          employee.FuncionarioID,
          holiday.FeriadoID,
        );
        if (!existingNoticeIds.has(noticeId)) {
          await createHolidayLeaveRewardNotice(employee, holiday);
          existingNoticeIds.add(noticeId);
          noticeCreated = true;
        }
      } catch (error) {
        console.warn(
          `Aviso do feriado não criado para ${employee.FuncionarioID}:`,
          error.message,
        );
        noticeFailed = true;
      }

      return {
        ...creditResult,
        confirmed: true,
        failed: false,
        noticeCreated,
        noticeFailed,
      };
    }),
  );
  return {
    eligible: eligible.length,
    applied: results.filter((result) => result.applied).length,
    confirmed: results.filter((result) => result.confirmed).length,
    failed: results.filter((result) => result.failed).length,
    noticesCreated: results.filter((result) => result.noticeCreated).length,
    noticesFailed: results.filter((result) => result.noticeFailed).length,
  };
};

// Escala 5x2: o credito automatico mensal ("5a folga" da antiga escala 6x1) fica desativado.
// Folgas extras sao geradas apenas por feriados, conversao de banco de horas e ajustes manuais da gestao.
export const AUTO_MONTHLY_LEAVE_CREDIT_ENABLED = false;

const ensureMonthlyLeaveCredits = async (profile, employees) => {
  if (!AUTO_MONTHLY_LEAVE_CREDIT_ENABLED || !isManager(profile)) {
    return {
      eligible: 0,
      applied: 0,
      confirmed: 0,
      failed: 0,
      noticesCreated: 0,
      noticesFailed: 0,
      disabled: !AUTO_MONTHLY_LEAVE_CREDIT_ENABLED,
    };
  }
  const month = todayIso().slice(0, 7);
  const eligible = employees.filter((employee) =>
    isMonthlyLeaveEmployeeEligible(employee, month),
  );
  const existingNoticeIds = new Set(
    (await runtime.list("Notificacoes", { profile }).catch(() => []))
      .filter((notice) => String(notice.Competencia || "") === month)
      .map((notice) => String(notice.NotificacaoID || "")),
  );
  const results = await Promise.all(
    eligible.map(async (employee) => {
      let creditResult;
      try {
        // A listagem inicial já guardou no runtime a chave física de cada
        // cadastro. Reutilizá-la evita baixar toda a tabela novamente para
        // cada funcionário e mantém compatibilidade com chaves antigas.
        creditResult = await applyMonthlyLeaveCredit(employee, profile, month);
      } catch (error) {
        console.warn(
          `Crédito mensal não aplicado para ${employee.FuncionarioID}:`,
          error.message,
        );
        return {
          applied: false,
          confirmed: false,
          failed: true,
          noticeCreated: false,
          noticeFailed: false,
        };
      }

      let noticeCreated = false;
      let noticeFailed = false;
      try {
        const noticeId = monthlyLeaveRewardNoticeId(
          employee.FuncionarioID,
          month,
        );
        if (!existingNoticeIds.has(noticeId)) {
          await createMonthlyLeaveRewardNotice(employee, profile, month);
          existingNoticeIds.add(noticeId);
          noticeCreated = true;
        }
      } catch (error) {
        console.warn(
          `Aviso mensal não criado para ${employee.FuncionarioID}:`,
          error.message,
        );
        noticeFailed = true;
      }

      return {
        ...creditResult,
        confirmed: true,
        failed: false,
        noticeCreated,
        noticeFailed,
      };
    }),
  );
  return {
    eligible: eligible.length,
    applied: results.filter((result) => result.applied).length,
    confirmed: results.filter((result) => result.confirmed).length,
    failed: results.filter((result) => result.failed).length,
    noticesCreated: results.filter((result) => result.noticeCreated).length,
    noticesFailed: results.filter((result) => result.noticeFailed).length,
  };
};

const MONTH_ABBR_PT = [
  "Jan", "Fev", "Mar", "Abr", "Mai", "Jun",
  "Jul", "Ago", "Set", "Out", "Nov", "Dez",
];

const formatCompetenceShort = (comp) => {
  const m = String(comp || "").match(/^(\d{4})-(\d{2})$/);
  if (!m) return String(comp || "");
  const idx = Number(m[2]) - 1;
  return idx >= 0 && idx < 12 ? `${MONTH_ABBR_PT[idx]}/${m[1]}` : `${m[2]}/${m[1]}`;
};

const formatDateShortBR = (value) => {
  const raw = String(value || "").slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw.split("-").reverse().join("/");
  return "";
};

const describeLeaveMovement = (entry, timeOffById) => {
  const id = String(entry.id || "");
  const delta = Math.round(Number(entry.delta || 0) * 100) / 100;
  const tipo = String(entry.tipo || "").trim();
  const motivo = String(entry.motivo || "").trim();
  const competence = String(entry.competencia || "").trim();
  const refId = String(entry.referenciaId || "").trim();
  const nomeFeriado = String(entry.nomeFeriado || "").trim();
  const dataFeriado = formatDateShortBR(entry.dataFeriado);
  const linkedTimeOff = refId ? timeOffById.get(refId) : null;

  if (id.startsWith("credito-mensal-") || /cr[eé]dito mensal|quinta folga/i.test(tipo)) {
    const comp = competence || (id.match(/(\d{4}-\d{2})$/)?.[1] || "");
    return {
      title: comp ? `Folga extra mensal · ${formatCompetenceShort(comp)}` : "Folga extra mensal",
      detail: "Crédito automático da virada do mês",
      category: "mensal",
    };
  }
  if (id.startsWith("credito-feriado-") || /feriado/i.test(tipo)) {
    const label = nomeFeriado || tipo.replace(/^cr[eé]dito por feriado:?\s*/i, "").trim() || "Feriado oficial";
    return {
      title: `Feriado · ${label}`,
      detail: dataFeriado ? `Folga compensatória do feriado (${dataFeriado})` : "Folga compensatória por feriado",
      category: "feriado",
    };
  }
  if (id.startsWith("saldo-inicial-") || /saldo inicial/i.test(tipo)) {
    return {
      title: "Saldo inicial cadastrado",
      detail: motivo || "Folgas registradas na entrada do cadastro",
      category: "inicial",
    };
  }
  if (id.startsWith("ajuste-manual-") || /ajuste manual/i.test(tipo)) {
    return {
      title: delta >= 0 ? "Folga concedida pela gestão" : "Ajuste manual da gestão",
      detail: motivo || (delta >= 0 ? "Crédito manual adicionado pela gestão" : "Débito manual aplicado pela gestão"),
      category: "ajuste",
    };
  }
  if (/banco de horas|hora extra/i.test(tipo) || /banco-horas/i.test(id)) {
    return {
      title: "Conversão de banco de horas",
      detail: motivo || tipo || "Saldo convertido em folga extra",
      category: "banco",
    };
  }
  if (/estorno|cancel/i.test(tipo) || (delta > 0 && /folga/i.test(id))) {
    const dt = linkedTimeOff ? formatDateShortBR(linkedTimeOff.DataInicio) : "";
    return {
      title: dt ? `Estorno de folga · ${dt}` : "Estorno de folga cancelada",
      detail: motivo || "Saldo devolvido após cancelamento",
      category: "estorno",
    };
  }
  if (delta < 0 && (id.startsWith("folga-") || /folga/i.test(tipo) || linkedTimeOff)) {
    const dtStart = linkedTimeOff ? formatDateShortBR(linkedTimeOff.DataInicio) : "";
    const dtEnd = linkedTimeOff && linkedTimeOff.DataFim && linkedTimeOff.DataFim !== linkedTimeOff.DataInicio
      ? formatDateShortBR(linkedTimeOff.DataFim)
      : "";
    const dateRangeText = dtStart ? (dtEnd ? `${dtStart} a ${dtEnd}` : dtStart) : "";
    const leaveKind = linkedTimeOff?.TipoFolga || tipo || "Folga";
    return {
      title: dateRangeText ? `Folga utilizada · ${dateRangeText}` : "Folga utilizada",
      detail: motivo || linkedTimeOff?.Motivo || leaveKind,
      category: "uso",
    };
  }
  return {
    title: tipo || (delta >= 0 ? "Crédito de folga extra" : "Uso de folga extra"),
    detail: motivo || (competence ? `Competência ${formatCompetenceShort(competence)}` : "Movimentação registrada no saldo"),
    category: delta >= 0 ? "credito" : "uso",
  };
};

export function buildEmployeeLeaveBalanceDetails({
  employee = {},
  movements = [],
  timeOff = [],
} = {}) {
  const empId = String(employee.FuncionarioID || "").trim();
  const currentBalance = Math.round(Number(employee.SaldoFolgas || 0) * 100) / 100;
  const timeOffById = new Map(
    (timeOff || [])
      .filter((item) => item && (item.FolgaID || item.id))
      .map((item) => [String(item.FolgaID || item.id), item]),
  );

  const byId = new Map();

  // 1. Movimentações formais da tabela MovimentosSaldoFolgas
  for (const row of movements || []) {
    if (!row) continue;
    if (empId && String(row.FuncionarioID || "").trim() !== empId) continue;
    const id = String(row.MovimentoID || "").trim();
    const delta = Number(row.AjusteAplicado ?? row.Delta ?? 0);
    if (!id || !Number.isFinite(delta) || delta === 0) continue;
    byId.set(id, {
      id,
      delta,
      tipo: row.Tipo || "",
      motivo: row.Motivo || row.Observacao || "",
      competencia: row.Competencia || "",
      referenciaId: row.ReferenciaID || "",
      nomeFeriado: row.NomeFeriado || "",
      dataFeriado: row.DataFeriado || "",
      date: row.DataMovimento || row.DataCriacao || "",
      actor: row.CriadoPor || "",
    });
  }

  // 2. Complementa com SaldoFolgasLancamentos gravados diretamente no cadastro do funcionário
  const ledger = employee.SaldoFolgasLancamentos && typeof employee.SaldoFolgasLancamentos === "object"
    ? employee.SaldoFolgasLancamentos
    : {};
  for (const [key, item] of Object.entries(ledger)) {
    if (!item || typeof item !== "object") continue;
    const delta = Number(item.Delta ?? item.AjusteAplicado ?? 0);
    if (!Number.isFinite(delta) || delta === 0) continue;
    if (!byId.has(key)) {
      byId.set(key, {
        id: key,
        delta,
        tipo: item.Tipo || "",
        motivo: item.Motivo || item.Observacao || "",
        competencia: item.Competencia || "",
        referenciaId: item.FolgaID || item.FeriadoID || item.ReferenciaID || "",
        nomeFeriado: item.NomeFeriado || "",
        dataFeriado: item.DataFeriado || "",
        date: item.DataAtualizacao || item.DataMovimento || "",
        actor: item.CriadoPor || "",
      });
    } else {
      const existing = byId.get(key);
      if (!existing.nomeFeriado && item.NomeFeriado) existing.nomeFeriado = item.NomeFeriado;
      if (!existing.dataFeriado && item.DataFeriado) existing.dataFeriado = item.DataFeriado;
      if (!existing.motivo && (item.Motivo || item.Observacao)) existing.motivo = item.Motivo || item.Observacao;
    }
  }

  const chronological = [...byId.values()]
    .map((entry) => {
      const desc = describeLeaveMovement(entry, timeOffById);
      return {
        id: entry.id,
        delta: Math.round(entry.delta * 100) / 100,
        title: desc.title,
        detail: desc.detail,
        category: desc.category,
        date: String(entry.date || ""),
        actor: String(entry.actor || ""),
      };
    })
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")) || a.id.localeCompare(b.id));

  // FIFO para explicar exatamente quais créditos compõem o saldo atual disponível
  const creditLots = chronological
    .filter((item) => item.delta > 0)
    .map((item) => ({ ...item, remaining: item.delta }));
  let debitPool = Math.round(
    chronological
      .filter((item) => item.delta < 0)
      .reduce((acc, item) => acc + Math.abs(item.delta), 0) * 100,
  ) / 100;

  for (const lot of creditLots) {
    if (debitPool <= 0) break;
    const consumed = Math.min(lot.remaining, debitPool);
    lot.remaining = Math.round((lot.remaining - consumed) * 100) / 100;
    debitPool = Math.round((debitPool - consumed) * 100) / 100;
  }

  const activeLeaves = creditLots
    .filter((lot) => lot.remaining > 0)
    .map((lot) => ({
      id: lot.id,
      units: lot.remaining,
      title: lot.title,
      detail: lot.detail,
      category: lot.category,
      date: lot.date,
      actor: lot.actor,
    }));

  const trackedAvailable = Math.round(
    activeLeaves.reduce((sum, item) => sum + item.units, 0) * 100,
  ) / 100;
  const legacyDiff = Math.round((currentBalance - trackedAvailable) * 100) / 100;

  if (currentBalance > 0 && legacyDiff > 0) {
    activeLeaves.unshift({
      id: "saldo-anterior",
      units: legacyDiff,
      title: "Saldo anterior ao extrato",
      detail: "Folgas acumuladas antes do detalhamento por origem",
      category: "legacy",
      date: String(employee.DataCriacao || ""),
      actor: "",
    });
  } else if (currentBalance <= 0) {
    activeLeaves.length = 0;
  } else if (legacyDiff < 0) {
    // Se o saldo atual é menor que os créditos rastreados (ex.: uso anterior ao extrato), ajusta FIFO
    let trim = Math.abs(legacyDiff);
    while (trim > 0 && activeLeaves.length) {
      const oldest = activeLeaves[0];
      const cut = Math.min(oldest.units, trim);
      oldest.units = Math.round((oldest.units - cut) * 100) / 100;
      trim = Math.round((trim - cut) * 100) / 100;
      if (oldest.units <= 0) activeLeaves.shift();
    }
  }

  const totalCredited = Math.round(
    chronological
      .filter((item) => item.delta > 0)
      .reduce((sum, item) => sum + item.delta, 0) * 100,
  ) / 100;
  const totalUsed = Math.round(
    chronological
      .filter((item) => item.delta < 0)
      .reduce((sum, item) => sum + Math.abs(item.delta), 0) * 100,
  ) / 100;

  return {
    employeeId: empId,
    employeeName: String(employee.Nome || "Colaborador"),
    storeName: String(employee.NomeLoja || ""),
    currentBalance,
    totalCredited,
    totalUsed,
    activeLeaves: [...activeLeaves].reverse(),
    history: [...chronological].reverse(),
  };
}

const currentEmployeeFrom = (employees, profile) =>
  employees.find(
    (employee) =>
      (profile.FuncionarioID &&
        String(employee.FuncionarioID || "") ===
          String(profile.FuncionarioID)) ||
      (profile.Email &&
        normalizeEmail(employee.Email) === normalizeEmail(profile.Email)),
  ) || null;

const holidayLeaveRewardsFor = async (profile, employee, holidays) => {
  if (!employee?.FuncionarioID || !isActiveEmployee(employee)) return [];
  const [notices, receipts] = await Promise.all([
    runtime.list("Notificacoes", { profile }).catch(() => []),
    runtime.list("ComunicadosLeituras", { profile }).catch(() => []),
  ]);
  const holidayById = new Map(
    holidays.map((holiday) => [String(holiday.FeriadoID || ""), holiday]),
  );
  const receiptIds = new Set(
    receipts.map((receipt) => String(receipt.LeituraID || "")),
  );
  return notices
    .filter(
      (notice) =>
        String(notice.Tipo || "") === "Folga extra de feriado" &&
        String(notice.DestinatarioID || "") ===
          String(employee.FuncionarioID),
    )
    .map((notice) => {
      const holidayId = String(
        notice.FeriadoID || notice.RegistoRelacionadoID || "",
      );
      const holiday = holidayById.get(holidayId) || {};
      return {
        holidayId,
        employeeId: employee.FuncionarioID,
        name: notice.NomeFeriado || holiday.NomeFeriado || "Feriado",
        date: notice.DataFeriado || holiday.Data || "",
        balance: Number(employee.SaldoFolgas || 0),
        credited: true,
        acknowledged: receiptIds.has(
          holidayLeaveRewardReceiptId(employee.FuncionarioID, holidayId),
        ),
        createdAt: notice.DataCriacao || "",
      };
    })
    .filter((reward) => reward.holidayId && !reward.acknowledged)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
};

const monthlyLeaveRewardFor = async (profile, employee, month) => {
  if (
    !employee?.FuncionarioID ||
    !isActiveEmployee(employee)
  ) {
    return null;
  }
  const movementId = `credito-mensal-${employee.FuncionarioID}-${month}`;
  const creditedInBalance =
    Number(employee.SaldoFolgasLancamentos?.[movementId]?.Delta || 0) === 1;
  const notice = await runtime.getById(
    "Notificacoes",
    monthlyLeaveRewardNoticeId(employee.FuncionarioID, month),
  );
  const credited =
    creditedInBalance ||
    String(notice?.DestinatarioID || "") === String(employee.FuncionarioID);
  if (!credited) return null;
  const receiptId = monthlyLeaveRewardReceiptId(
    employee.FuncionarioID,
    month,
  );
  const receipt = await runtime.getById("ComunicadosLeituras", receiptId);
  return {
    month,
    employeeId: employee.FuncionarioID,
    balance: Number(employee.SaldoFolgas || 0),
    credited: true,
    acknowledged: Boolean(receipt),
  };
};

const employeeEntryForTimeOff = async (record, profile) =>
  runtime.resolveEmployeeEntry(
    {
      FuncionarioID: record.FuncionarioID,
      funcionarioId: record.funcionarioId,
      EmailFuncionario: record.EmailFuncionario,
      NomeFuncionario: record.NomeFuncionario,
      LojaID: record.LojaID || profile.LojaID || "",
    },
    { profile },
  );

const reconcileTimeOffBalance = async (
  record,
  profile,
  knownEmployeeEntry = null,
) => {
  const employeeEntry =
    knownEmployeeEntry || (await employeeEntryForTimeOff(record, profile));
  const employee = employeeEntry?.record || null;
  assert(employee, "Funcionário não encontrado para atualizar o saldo.");
  if (!role(employee).includes("admin")) {
    await applyMonthlyLeaveCredit(
      employee,
      profile,
      todayIso().slice(0, 7),
      employeeEntry.storageKey,
    );
  }
  const units = timeOffBalanceUnits(record);
  const approved = record.Status === APP.status.approved;
  const movementId = `folga-${record.FolgaID}`;
  const result = await runtime.applyEmployeeLeaveBalance({
    employeeId: employee.FuncionarioID,
    storageKey: employeeEntry.storageKey,
    movementKey: movementId,
    desiredDelta: approved ? -units : 0,
    metadata: {
      Tipo: approved ? "Débito de folga aprovada" : "Estorno de folga",
      FolgaID: record.FolgaID,
      DataInicio: record.DataInicio,
      DataFim: record.DataFim,
      Quantidade: units,
    },
  });
  await saveLeaveBalanceMovement({
    movementId,
    employee,
    type: approved ? "Débito de folga aprovada" : "Estorno de folga",
    competence: String(record.DataInicio || "").slice(0, 7),
    referenceId: record.FolgaID,
    result,
    actor: profile,
  });
  return result;
};

const reconcilePendingTimeOffBalances = async (profile, records) => {
  if (!isManager(profile)) return 0;
  const pending = records
    .filter(
      (record) =>
        record.Status === APP.status.approved &&
        record.SaldoFolgasStatus === "Pendente" &&
        record.FolgaID,
    )
    .slice(0, 25);
  let recovered = 0;
  for (const record of pending) {
    try {
      const employeeEntry = await employeeEntryForTimeOff(record, profile);
      if (!employeeEntry) continue;
      await reconcileTimeOffBalance(record, profile, employeeEntry);
      await runtime.patch("Folgas", record.FolgaID, {
        SaldoFolgasStatus: "Aplicado",
        SaldoFolgasErro: "",
        SaldoFolgasUltimaTentativa: nowIso(),
      });
      recovered += 1;
    } catch (error) {
      console.warn(
        `Saldo da folga ${record.FolgaID} ainda aguarda reconciliação:`,
        error.message,
      );
    }
  }
  return recovered;
};

export function computeAuditDiffs(beforeObj, afterObj) {
  if (!beforeObj || !afterObj || typeof beforeObj !== "object" || typeof afterObj !== "object") {
    return [];
  }
  const ignoredKeys = new Set(["AtualizadoEm", "AtualizadoPor", "CriadoEm", "CriadoPor", "HistoricoAlteracoes"]);
  const keys = new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)]);
  const diffs = [];
  for (const key of keys) {
    if (ignoredKeys.has(key)) continue;
    const prevVal = beforeObj[key];
    const nextVal = afterObj[key];
    const prevStr = prevVal === undefined || prevVal === null ? "" : typeof prevVal === "object" ? JSON.stringify(prevVal) : String(prevVal);
    const nextStr = nextVal === undefined || nextVal === null ? "" : typeof nextVal === "object" ? JSON.stringify(nextVal) : String(nextVal);
    if (prevStr !== nextStr) {
      diffs.push({
        campo: key,
        valorAnterior: prevStr,
        valorNovo: nextStr,
        resumo: `${key} alterado de "${prevStr || "vazio"}" para "${nextStr || "vazio"}"`,
      });
    }
  }
  return diffs;
}

export async function audit(action, module, recordId, details = {}) {
  const profile = await runtime.requireProfile();
  const diffs = Array.isArray(details.diffs)
    ? details.diffs
    : computeAuditDiffs(details.before, details.after);
  const firstDiff = diffs[0] || null;
  const campoAlterado = details.campo || details.field || (firstDiff ? firstDiff.campo : "");
  const valorAnterior =
    details.valorAnterior !== undefined
      ? String(details.valorAnterior)
      : firstDiff
        ? firstDiff.valorAnterior
        : typeof details.before === "string"
          ? details.before
          : "";
  const valorNovo =
    details.valorNovo !== undefined
      ? String(details.valorNovo)
      : firstDiff
        ? firstDiff.valorNovo
        : typeof details.after === "string"
          ? details.after
          : "";
  const resumoAlteracao =
    details.resumo ||
    details.message ||
    (diffs.length ? diffs.map((d) => d.resumo).join("; ") : `${action} em ${module}`);
  const now = nowIso();
  const deviceInfo =
    details.device ||
    details.dispositivo ||
    (typeof navigator !== "undefined" && navigator.userAgent ? navigator.userAgent : "Aplicação Web / Servidor");
  const ipOrigin = details.ip || details.origemIp || "Sessão Autenticada";
  const entry = {
    AuditoriaID: uuid(),
    DataHora: now,
    Quando: now,
    QuemID: profile.UsuarioID || profile.FuncionarioID || profile.Email || "",
    QuemNome: profile.Nome || "",
    QuemPerfil: profile.Perfil || "",
    EmailUtilizador: profile.Email,
    NomeUtilizador: profile.Nome,
    LojaID: details.LojaID || profile.LojaID || (details.after && details.after.LojaID) || (details.before && details.before.LojaID) || "",
    FuncionarioID: profile.FuncionarioID || "",
    ColaboradorAfetadoID:
      details.employeeId ||
      details.FuncionarioID ||
      (details.after && details.after.FuncionarioID) ||
      (details.before && details.before.FuncionarioID) ||
      recordId ||
      "",
    ColaboradorAfetadoNome:
      details.employeeName ||
      (details.after && (details.after.NomeCompleto || details.after.FuncionarioNome || details.after.Nome)) ||
      (details.before && (details.before.NomeCompleto || details.before.FuncionarioNome || details.before.Nome)) ||
      "",
    Acao: action,
    Modulo: module,
    OndeModulo: module,
    OndeTela: details.tela || module,
    RegistoID: recordId || "",
    CampoAlterado: campoAlterado,
    ValorAnterior: valorAnterior,
    ValorNovo: valorNovo,
    ResumoAlteracao: resumoAlteracao,
    Justificativa: details.justificativa || details.reason || "",
    Diffs: diffs,
    DadosAnteriores: details.before || "",
    DadosNovos: details.after || details,
    OrigemIP: ipOrigin,
    OrigemDispositivo: deviceInfo,
    EnderecoOuOrigem: `${ipOrigin} | ${deviceInfo}`,
    Resultado: "Sucesso",
    Mensagem: resumoAlteracao,
  };
  await runtime.create("Auditoria", entry).catch((error) => {
    console.warn("Auditoria não gravada:", error.message);
  });
  return entry;
}

// Delivery is authorized and deduplicated by the Worker against the saved notice.
export async function dispatchWhatsAppNotification({ notificationId = "" }) {
  if (!notificationId || !runtime.auth?.currentUser) return;
  try {
    return await requestWorker("/wa-notify", { notificationId });
  } catch (error) {
    console.warn("[WA] Notificação salva; envio não confirmado:", error.message);
  }
}

export async function createNotification({
  employeeId = "",
  email = "",
  storeId = "",
  subject,
  message,
  type = "Sistema",
  relatedId = "",
  severity = "info",
}) {
  assert(String(subject || "").trim() && String(message || "").trim(), "A notificação precisa de assunto e mensagem.");
  const notifId = relatedId
    ? `notif_${(await sha256Hex(JSON.stringify([type, relatedId, employeeId, normalizeEmail(email), storeId]))).slice(0, 40)}`
    : uuid();

  const saved = await runtime.upsert("Notificacoes", {
    NotificacaoID: notifId,
    Destinatario: normalizeEmail(email),
    DestinatarioID: employeeId,
    LojaID: storeId,
    Assunto: subject,
    Mensagem: message,
    Tipo: type,
    Severidade: severity,
    Status: "Pendente",
    DataCriacao: nowIso(),
    DataEnvio: nowIso(),
    DataLeitura: "",
    LidoPor: "",
    Canal: "Aplicação",
    TentativasEnvio: 0,
    LinkAcao: "",
    Erro: "",
    RegistoRelacionadoID: relatedId,
    CriadoPorUID: runtime.auth?.currentUser?.uid || "",
    CriadoPor: runtime.profile?.Email || "",
  });
  void dispatchWhatsAppNotification({ notificationId: saved.NotificacaoID });
  return saved;
}

export async function createNotificationOnce({
  employeeId = "",
  email = "",
  storeId = "",
  subject,
  message,
  type = "Sistema",
  relatedId = "",
  severity = "info",
}) {
  if (relatedId) {
    try {
      const existing = await runtime.list("Notificacoes", { profile: null });
      const found = existing.find(
        (n) =>
          n.Tipo === type &&
          String(n.RegistoRelacionadoID || "") === String(relatedId) &&
          (!employeeId || String(n.DestinatarioID || "") === String(employeeId))
      );
      if (found) return found;
    } catch (_) {}
  }
  return createNotification({
    employeeId,
    email,
    storeId,
    subject,
    message,
    type,
    relatedId,
    severity,
  });
}

const dashboardFrom = (stores, employees, records) => {
  const today = todayIso();
  const next = new Date(`${today}T12:00:00`);
  next.setDate(next.getDate() + 7);
  const nextKey = todayIso(next);
  const active = records.filter((record) =>
    [APP.status.approved, APP.status.pending].includes(record.Status),
  );
  return {
    cards: {
      totalFuncionariosAtivos: employees.filter((item) =>
        asBoolean(item.Ativo),
      ).length,
      totalLojasAtivas: stores.filter((item) => asBoolean(item.Ativa)).length,
      folgasHoje: active.filter(
        (item) =>
          String(item.DataInicio || "") <= today &&
          String(item.DataFim || item.DataInicio || "") >= today,
      ).length,
      folgasProximos7Dias: active.filter(
        (item) =>
          String(item.DataInicio || "") >= today &&
          String(item.DataInicio || "") <= nextKey,
      ).length,
      pedidosPendentes: records.filter(
        (item) => item.Status === APP.status.pending,
      ).length,
    },
    proximasFolgas: active
      .filter(
        (item) => String(item.DataFim || item.DataInicio || "") >= today,
      )
      .sort((a, b) =>
        String(a.DataInicio || "").localeCompare(String(b.DataInicio || "")),
      )
      .slice(0, 10),
  };
};

async function bootstrap({ fast = false } = {}) {
  const startedAt = Date.now();
  const profile = await runtime.requireProfile();
  if (fast) {
    // Authentication and profile validation remain mandatory. Operational
    // collections and reconciliations belong to the existing deferred load,
    // so a large table or notification read never delays opening the shell.
    return {
      app: { name: APP.name, version: APP.version },
      user: sessionUser(profile),
      permissions: PERMISSIONS[profile.Perfil] || [],
      stores: [], employees: [], timeOff: [], holidays: [], users: [], dashboard: {},
      monthlyLeaveReward: null, holidayLeaveRewards: [], monthlyCreditReport: null,
      deferred: true,
      usersDeferred: isAdmin(profile),
      performance: { mode: "firebase-profile", serverMs: Date.now() - startedAt },
    };
  }
  let stores = [], initialEmployees = [], timeOff = [], holidays = [];
  try {
    [stores, initialEmployees, timeOff, holidays] = await Promise.all([
      runtime.list("Lojas", { profile }).catch(() => []),
      runtime.list("Funcionarios", { profile }).catch(() => []),
      runtime.list("Folgas", { profile }).catch(() => []),
      runtime.list("Feriados", { profile }).catch(() => []),
    ]);
  } catch (loadErr) {
    console.warn("Aviso ao carregar dados no bootstrap:", loadErr);
  }
  // Crédito mensal e reconciliações são executados em segundo plano sem bloquear o login
  ensureMonthlyLeaveCredits(profile, initialEmployees).catch((error) =>
    console.warn("Crédito mensal em segundo plano:", error.message),
  );
  reconcilePendingTimeOffBalances(profile, timeOff).catch((error) =>
    console.warn("Reconciliação de saldos de folgas:", error.message),
  );
  const employees = initialEmployees;
  const visibleTimeOff = timeOff;
  const ownEmployee = currentEmployeeFrom(employees, profile);
  const currentEmployee = ownEmployee || employees[0] || {};
  const currentMonth = todayIso().slice(0, 7);
  const [monthlyLeaveReward, holidayLeaveRewards] = await Promise.all([
    monthlyLeaveRewardFor(profile, ownEmployee, currentMonth).catch((err) => {
      console.warn("Aviso ao calcular recompensa de folga:", err);
      return null;
    }),
    holidayLeaveRewardsFor(profile, ownEmployee, holidays).catch((err) => {
      console.warn("Aviso ao calcular recompensas de feriados:", err);
      return [];
    }),
  ]);
  const ownStoreId = String(profile.LojaID || currentEmployee.LojaID || "");
  const ownStoreName = String(
    profile.NomeLoja || currentEmployee.NomeLoja || "",
  );
  const effectiveProfile = {
    ...profile,
    Nome: profile.Nome || currentEmployee.Nome || "",
    Email: profile.Email || currentEmployee.Email || "",
    LojaID: ownStoreId,
    NomeLoja: ownStoreName,
    Cargo: profile.Cargo || currentEmployee.Cargo || "",
    PoliticaPrivacidadeCiente: asBoolean(
      profile.PoliticaPrivacidadeCiente || ownEmployee?.PoliticaPrivacidadeCiente,
    ),
    PoliticaPrivacidadeData:
      profile.PoliticaPrivacidadeData ||
      ownEmployee?.PoliticaPrivacidadeData ||
      "",
    PoliticaPrivacidadeVersao:
      profile.PoliticaPrivacidadeVersao ||
      ownEmployee?.PoliticaPrivacidadeVersao ||
      "1.0",
    PoliticaPrivacidadeAssinatura:
      profile.PoliticaPrivacidadeAssinatura ||
      ownEmployee?.PoliticaPrivacidadeAssinatura ||
      "",
  };
  const visibleStores =
    stores.length || !ownStoreId
      ? stores
      : [{ LojaID: ownStoreId, NomeLoja: ownStoreName || "Minha loja", Ativa: true }];
  return {
    app: { name: APP.name, version: APP.version },
    user: sessionUser(effectiveProfile),
    permissions: PERMISSIONS[profile.Perfil] || [],
    stores: visibleStores,
    employees,
    timeOff: visibleTimeOff,
    holidays,
    users: [],
    dashboard: dashboardFrom(visibleStores, employees, visibleTimeOff),
    monthlyLeaveReward,
    holidayLeaveRewards,
    monthlyCreditReport: null,
    deferred: false,
    usersDeferred: isAdmin(profile),
    performance: { mode: "firebase-direct", serverMs: Date.now() - startedAt },
  };
}

const normalizeStore = (payload, current, profile) => ({
  ...(current || {}),
  ...payload,
  LojaID: current?.LojaID || payload.LojaID || uuid(),
  NomeLoja: String(payload.NomeLoja || "").trim(),
  CodigoLoja: String(payload.CodigoLoja || "").trim(),
  CNPJ: String(payload.CNPJ || "").trim(),
  Morada: String(payload.Morada || "").trim(),
  Cidade: String(payload.Cidade || "").trim(),
  ResponsavelNome: String(payload.ResponsavelNome || "").trim(),
  ResponsavelEmail: normalizeEmail(payload.ResponsavelEmail),
  CalendarID: String(payload.CalendarID || "").trim(),
  LimiteFolgasPorDia: Math.max(1, Number(payload.LimiteFolgasPorDia || 1)),
  DiasFuncionamento: payload.DiasFuncionamento || "1,2,3,4,5,6",
  HorarioAbertura: payload.HorarioAbertura || "",
  HorarioFecho: payload.HorarioFecho || "",
  Ativa: payload.Ativa !== false,
  DataCriacao: current?.DataCriacao || nowIso(),
  CriadoPor: current?.CriadoPor || profile.Email,
  DataAtualizacao: nowIso(),
});

export const buildFixedOffHistory = (
  current,
  nextFirst,
  nextSecond,
  effectiveDate = todayIso(),
) => {
  const cleanFirst = String(nextFirst || "").trim();
  const cleanSecond = String(nextSecond || "").trim();
  const existing = Array.isArray(current?.HistoricoFolgasFixas)
    ? current.HistoricoFolgasFixas
        .filter((entry) => entry && typeof entry === "object")
        .map((entry) => ({
          vigenteDe: String(entry.vigenteDe || "").slice(0, 10),
          vigenteAte: String(entry.vigenteAte || "").slice(0, 10),
          dia1: String(entry.dia1 || "").trim(),
          dia2: String(entry.dia2 || "").trim(),
          ...(entry.diasTrabalho ? { diasTrabalho: String(entry.diasTrabalho) } : {}),
        }))
    : [];
  if (!current) {
    return existing;
  }
  const prevFirst = String(current.DiaFolgaPreferencial || "").trim();
  const prevSecond = String(current.SegundoDiaFolgaPreferencial || "").trim();
  const changed =
    preferredWeekdayIndex(prevFirst) !== preferredWeekdayIndex(cleanFirst) ||
    preferredWeekdayIndex(prevSecond) !== preferredWeekdayIndex(cleanSecond);
  if (!changed) {
    return existing;
  }
  const eff = /^\d{4}-\d{2}-\d{2}$/.test(String(effectiveDate || ""))
    ? String(effectiveDate).slice(0, 10)
    : todayIso();
  const prevDateObj = new Date(`${eff}T12:00:00Z`);
  prevDateObj.setUTCDate(prevDateObj.getUTCDate() - 1);
  const yesterday = prevDateObj.toISOString().slice(0, 10);

  let history = existing.length
    ? existing.map((entry) => ({ ...entry }))
    : [
        {
          vigenteDe: /^\d{4}-\d{2}-\d{2}$/.test(String(current.DataAdmissao || "").slice(0, 10))
            ? String(current.DataAdmissao).slice(0, 10)
            : "2020-01-01",
          vigenteAte: yesterday,
          dia1: prevFirst,
          dia2: prevSecond,
        },
      ];

  history = history.filter((entry) => entry.vigenteDe !== eff);
  for (const entry of history) {
    if ((!entry.vigenteAte || entry.vigenteAte >= eff) && entry.vigenteDe <= yesterday) {
      entry.vigenteAte = yesterday;
    }
  }
  history.push({
    vigenteDe: eff,
    vigenteAte: "",
    dia1: cleanFirst,
    dia2: cleanSecond,
  });
  return history.sort((a, b) =>
    String(a.vigenteDe || "").localeCompare(String(b.vigenteDe || "")),
  );
};

const normalizeEmployee = async (payload, current, profile) => {
  const store = payload.LojaID
    ? await runtime.getById("Lojas", payload.LojaID)
    : null;
  const etapaAtual = Number(payload.EtapaAdmissao ?? current?.EtapaAdmissao ?? 1) || 1;
  const historicoEtapas = {
    ...(current?.HistoricoEtapasAdmissao || {}),
    ...(payload.HistoricoEtapasAdmissao || {}),
  };
  if (!historicoEtapas["1"]) {
    historicoEtapas["1"] = {
      etapa: 1,
      titulo: "Pré-cadastro / Link enviado",
      data: current?.DataCriacao || nowIso(),
      responsavel: current?.CriadoPor || profile?.Email || "Sistema",
    };
  }
  return {
    ...(current || {}),
    ...payload,
    FuncionarioID: current?.FuncionarioID || payload.FuncionarioID || uuid(),
    Nome: String(payload.Nome ?? current?.Nome ?? "").trim(),
    NomeSocial: String(payload.NomeSocial ?? current?.NomeSocial ?? "").trim(),
    Email: normalizeEmail(payload.Email ?? current?.Email ?? ""),
    Telefone: String(payload.Telefone ?? current?.Telefone ?? "").trim(),
    WhatsApp: String(payload.WhatsApp ?? payload.Telefone ?? current?.WhatsApp ?? current?.Telefone ?? "").trim(),
    CPF: String(payload.CPF ?? current?.CPF ?? "").trim(),
    RG: String(payload.RG ?? current?.RG ?? "").trim(),
    DataNascimento: String(payload.DataNascimento ?? current?.DataNascimento ?? "").trim(),
    EstadoCivil: String(payload.EstadoCivil ?? current?.EstadoCivil ?? "").trim(),
    NomeMae: String(payload.NomeMae ?? current?.NomeMae ?? "").trim(),
    NomePai: String(payload.NomePai ?? current?.NomePai ?? "").trim(),
    CEP: String(payload.CEP ?? current?.CEP ?? "").trim(),
    Endereco: String(payload.Endereco ?? current?.Endereco ?? "").trim(),
    NumeroEndereco: String(payload.NumeroEndereco ?? current?.NumeroEndereco ?? "").trim(),
    Complemento: String(payload.Complemento ?? current?.Complemento ?? "").trim(),
    Bairro: String(payload.Bairro ?? current?.Bairro ?? "").trim(),
    Cidade: String(payload.Cidade ?? current?.Cidade ?? "").trim(),
    UF: String(payload.UF ?? current?.UF ?? "").trim(),
    ContatoEmergenciaNome: String(payload.ContatoEmergenciaNome ?? current?.ContatoEmergenciaNome ?? "").trim(),
    ContatoEmergenciaParentesco: String(payload.ContatoEmergenciaParentesco ?? current?.ContatoEmergenciaParentesco ?? "").trim(),
    ContatoEmergenciaTelefone: String(payload.ContatoEmergenciaTelefone ?? current?.ContatoEmergenciaTelefone ?? "").trim(),
    LojaID: String(payload.LojaID ?? current?.LojaID ?? ""),
    NomeLoja: store?.NomeLoja || payload.NomeLoja || current?.NomeLoja || "",
    Cargo: String(payload.Cargo ?? current?.Cargo ?? "").trim(),
    Setor: String(payload.Setor ?? current?.Setor ?? "").trim(),
    Perfil: payload.Perfil || current?.Perfil || APP.profiles.employee,
    AvatarID: /^avatar-(0[0-9]|1[01])$/.test(String(payload.AvatarID || ""))
      ? String(payload.AvatarID)
      : current?.AvatarID || "avatar-00",
    DataAdmissao: payload.DataAdmissao ?? current?.DataAdmissao ?? "",
    TipoContrato: payload.TipoContrato ?? current?.TipoContrato ?? "",
    PeriodoExperienciaDias: Number(payload.PeriodoExperienciaDias ?? current?.PeriodoExperienciaDias ?? 90) || 90,
    TurnoTrabalho: String(payload.TurnoTrabalho ?? current?.TurnoTrabalho ?? "").trim(),
    SalarioBase: Number(payload.SalarioBase ?? current?.SalarioBase ?? 0) || 0,
    ChavePix: String(payload.ChavePix ?? current?.ChavePix ?? "").trim(),
    BancoNome: String(payload.BancoNome ?? current?.BancoNome ?? "").trim(),
    BancoAgencia: String(payload.BancoAgencia ?? current?.BancoAgencia ?? "").trim(),
    BancoConta: String(payload.BancoConta ?? current?.BancoConta ?? "").trim(),
    BancoTipoConta: String(payload.BancoTipoConta ?? current?.BancoTipoConta ?? "").trim(),
    DiasTrabalhoSemana: payload.DiasTrabalhoSemana ?? current?.DiasTrabalhoSemana ?? "",
    DiaFolgaPreferencial: (() => {
      const first = String(payload.DiaFolgaPreferencial ?? current?.DiaFolgaPreferencial ?? "").trim();
      const second = String(payload.SegundoDiaFolgaPreferencial ?? current?.SegundoDiaFolgaPreferencial ?? "").trim();
      const firstIdx = preferredWeekdayIndex(first);
      const secondIdx = preferredWeekdayIndex(second);
      assert(
        firstIdx === null || secondIdx === null || firstIdx !== secondIdx,
        "A 1ª e a 2ª folga fixa não podem ser no mesmo dia da semana.",
      );
      return first;
    })(),
    SegundoDiaFolgaPreferencial: String(payload.SegundoDiaFolgaPreferencial ?? current?.SegundoDiaFolgaPreferencial ?? "").trim(),
    HistoricoFolgasFixas: Array.isArray(payload.HistoricoFolgasFixas)
      ? payload.HistoricoFolgasFixas
      : buildFixedOffHistory(
          current,
          payload.DiaFolgaPreferencial ?? current?.DiaFolgaPreferencial ?? "",
          payload.SegundoDiaFolgaPreferencial ?? current?.SegundoDiaFolgaPreferencial ?? "",
          todayIso(),
        ),
    SaldoFolgas: Number(payload.SaldoFolgas ?? current?.SaldoFolgas ?? 0),
    EtapaAdmissao: etapaAtual,
    HistoricoEtapasAdmissao: historicoEtapas,
    CadastroValidado: Boolean(payload.CadastroValidado ?? current?.CadastroValidado ?? false),
    ValidadoPor: String(payload.ValidadoPor ?? current?.ValidadoPor ?? ""),
    ValidadoEm: String(payload.ValidadoEm ?? current?.ValidadoEm ?? ""),
    DataEfetivacao: String(payload.DataEfetivacao ?? current?.DataEfetivacao ?? ""),
    DataDesligamento: String(payload.DataDesligamento ?? current?.DataDesligamento ?? ""),
    MotivoDesligamento: String(payload.MotivoDesligamento ?? current?.MotivoDesligamento ?? ""),
    DossieDocumentos: {
      ...(current?.DossieDocumentos || {}),
      ...(payload.DossieDocumentos || {}),
    },
    Ativo: payload.Ativo !== undefined ? payload.Ativo !== false : current?.Ativo !== false,
    DataCriacao: current?.DataCriacao || nowIso(),
    CriadoPor: current?.CriadoPor || profile.Email,
    DataAtualizacao: nowIso(),
  };
};

const configValue = (rows, key, fallback) => {
  const record = rows.find(
    (item) =>
      String(item.Chave || "").trim().toLowerCase() === key.toLowerCase(),
  );
  return record ? record.Valor : fallback;
};

const dayDistance = (from, to) => {
  const first = new Date(`${from}T12:00:00`).getTime();
  const last = new Date(`${to}T12:00:00`).getTime();
  return Number.isFinite(first) && Number.isFinite(last)
    ? Math.round((last - first) / 86400000)
    : 0;
};

const dateKey = (value) => String(value || "").slice(0, 10);

const weekdayLabels = [
  "Domingo",
  "Segunda",
  "Terça",
  "Quarta",
  "Quinta",
  "Sexta",
  "Sábado",
];

const operationalRuleMatches = (rule, employee, day) => {
  if (!asBoolean(rule.Ativa)) return false;
  if (rule.LojaID && String(rule.LojaID) !== String(employee.LojaID)) {
    return false;
  }
  if (
    rule.Cargo &&
    String(rule.Cargo).toLowerCase() !== String(employee.Cargo || "").toLowerCase()
  ) {
    return false;
  }
  const configuredDay = String(rule.DiaSemana || "Todos").toLowerCase();
  if (!configuredDay || configuredDay === "todos") return true;
  const weekday = new Date(`${day}T12:00:00`).getDay();
  return (
    configuredDay === String(weekday) ||
    weekdayLabels[weekday].toLowerCase().startsWith(configuredDay.slice(0, 5))
  );
};

const validateTimeOffPolicies = async ({
  profile,
  employee,
  start,
  end,
  current = null,
  approving = false,
  type = "",
}) => {
  const isMedical = String(type || current?.TipoFolga || "").toLowerCase().includes("atestado");
  if (isMedical) return; // Atestados médicos legais não sofrem bloqueio de antecedência, feriado ou limite operacional
  const requestedDays = dateRange(start, end);
  const employeeRequest =
    role(profile).includes("funcion") ||
    role(profile).includes("chefe de cozinha");
  const [config, holidays] = await Promise.all([
    runtime.list("Configuracoes", { profile }),
    runtime.list("Feriados", { profile }),
  ]);

  if (employeeRequest && !current) {
    const today = todayIso();
    const minimum = Math.max(
      0,
      Number(configValue(config, "Prazo mínimo de antecedência", 0)),
    );
    const maximum = Math.max(
      minimum,
      Number(configValue(config, "Prazo máximo para pedido", 180)),
    );
    const distance = dayDistance(today, start);
    assert(
      distance >= minimum,
      `O pedido precisa ser feito com pelo menos ${minimum} dia(s) de antecedência.`,
    );
    assert(
      distance <= maximum,
      `O pedido só pode ser feito com até ${maximum} dia(s) de antecedência.`,
    );
    // Pedidos de funcionários aos sábados e domingos são permitidos em todas
    // as lojas. Os demais limites operacionais continuam sendo validados.
    if (
      !asBoolean(configValue(config, "Permitir folga em feriado", true))
    ) {
      const holidayDays = new Set(
        holidays
          .filter((item) => item.Ativo !== false)
          .filter(
            (item) =>
              !item.LojaID || String(item.LojaID) === String(employee.LojaID),
          )
          .map((item) => String(item.Data || "").slice(0, 10)),
      );
      assert(
        !requestedDays.some((day) => holidayDays.has(day)),
        "Pedidos de folga em feriados não estão permitidos.",
      );
    }
  }

  if (!approving) return;
  const [store, records, employees, rules] = await Promise.all([
    runtime.getById("Lojas", employee.LojaID),
    runtime.list("Folgas", { profile }),
    runtime.list("Funcionarios", { profile }),
    runtime.list("RegrasOperacionais", { profile }),
  ]);
  const baseLimit = Math.max(
    1,
    Number(
      store?.LimiteFolgasPorDia ||
        configValue(
          config,
          "Limite padrão de funcionários de folga por dia",
          1,
        ),
    ),
  );
  const activeEmployees = employees.filter(
    (item) =>
      asBoolean(item.Ativo) &&
      String(item.LojaID) === String(employee.LojaID),
  );

  requestedDays.forEach((day) => {
    const matchingRules = rules.filter((rule) =>
      operationalRuleMatches(rule, employee, day),
    );
    const blockingRules = matchingRules.filter((rule) =>
      String(rule.ModoValidacao || "Bloquear")
        .toLowerCase()
        .includes("bloque"),
    );
    const configuredLimits = blockingRules
      .map((rule) => Number(rule.LimiteFolgasDia || 0))
      .filter((value) => value > 0);
    const dailyLimit = configuredLimits.length
      ? Math.min(baseLimit, ...configuredLimits)
      : baseLimit;
    const approvedEmployeeIds = new Set(
      records
        .filter(
          (item) =>
            item.FolgaID !== current?.FolgaID &&
            item.Status === APP.status.approved &&
            String(item.LojaID) === String(employee.LojaID) &&
            dateKey(item.DataInicio) <= day &&
            dateKey(item.DataFim || item.DataInicio) >= day,
        )
        .map((item) => item.FuncionarioID),
    );
    approvedEmployeeIds.add(employee.FuncionarioID);
    assert(
      approvedEmployeeIds.size <= dailyLimit,
      `O limite de ${dailyLimit} funcionário(s) de folga em ${day} foi atingido.`,
    );
    const requiredWorking = Math.max(
      0,
      ...blockingRules.map((rule) => Number(rule.MinimoTrabalhando || 0)),
    );
    if (requiredWorking) {
      const working = activeEmployees.filter(
        (item) => !approvedEmployeeIds.has(item.FuncionarioID),
      ).length;
      assert(
        working >= requiredWorking,
        `A aprovação deixaria somente ${working} funcionário(s) trabalhando em ${day}; o mínimo é ${requiredWorking}.`,
      );
    }
  });
};

const createOrUpdateTimeOff = async (payload, current = null) => {
  const profile = await runtime.requireProfile();
  const employeeId =
    payload.FuncionarioID ||
    payload.funcionarioId ||
    current?.FuncionarioID ||
    profile.FuncionarioID;
  const employee = await runtime.getById("Funcionarios", employeeId);
  assert(employee, "Funcionário não encontrado.");
  scopeRecord(profile, employee);
  const start = String(payload.DataInicio || payload.dataInicio || "");
  const end = String(payload.DataFim || payload.dataFim || start);
  assert(/^\d{4}-\d{2}-\d{2}$/.test(start), "Informe a data inicial.");
  assert(/^\d{4}-\d{2}-\d{2}$/.test(end), "Informe a data final.");
  assert(end >= start, "A data final não pode ser anterior à data inicial.");
  assert(
    dateRange(start, end).length <= 30,
    "Uma folga pode ter no máximo 30 dias.",
  );
  const records = await runtime.list("Folgas", { profile });
  const conflict = records.find(
    (item) =>
      item.FolgaID !== current?.FolgaID &&
      item.FuncionarioID === employeeId &&
      ![APP.status.cancelled, APP.status.rejected].includes(item.Status) &&
      dateKey(item.DataInicio) <= end &&
      dateKey(item.DataFim || item.DataInicio) >= start,
  );
  assert(!conflict, "Já existe uma folga deste funcionário nesse período.");

  const employeeRequest =
    role(profile).includes("funcion") ||
    role(profile).includes("chefe de cozinha");
  const type = payload.TipoFolga || current?.TipoFolga || "Folga";
  const period = payload.Periodo || current?.Periodo || "Dia inteiro";
  if (
    employeeRequest &&
    !asBoolean(
      configValue(
        await runtime.list("Configuracoes", { profile }),
        "Permitir meia folga",
        true,
      ),
    )
  ) {
    assert(
      !String(type).toLowerCase().includes("meia") &&
        !["manhã", "manha", "tarde", "personalizado"].includes(
          String(period).toLowerCase(),
        ),
      "Pedidos de meia folga não estão permitidos.",
    );
  }
  const rawReplacedFixedDate = String(
    payload.FolgaFixaSubstituidaData ??
      payload.folgaFixaSubstituidaData ??
      current?.FolgaFixaSubstituidaData ??
      "",
  )
    .trim()
    .slice(0, 10);
  const replacedFixedDate = employeeRequest ? "" : rawReplacedFixedDate;
  if (replacedFixedDate) {
    assert(
      /^\d{4}-\d{2}-\d{2}$/.test(replacedFixedDate),
      "Informe uma data válida para a folga fixa substituída.",
    );
    assert(
      start === end,
      "A substituição provisória de folga fixa deve ser registrada para um único dia.",
    );
    assert(
      replacedFixedDate !== start,
      "A data da folga fixa substituída deve ser diferente da nova data de folga.",
    );
  }

  const intendedStatus =
    current?.Status ||
    (employeeRequest ? APP.status.pending : payload.Status || APP.status.approved);

  const units = timeOffBalanceUnits({
    TipoFolga: type,
    Periodo: period,
    DataInicio: start,
    DataFim: end,
    FolgaFixaSubstituidaData: replacedFixedDate,
  });
  const employeeBalance = Number(employee.SaldoFolgas || 0);

  if (employeeRequest && units > 0) {
    assert(
      employeeBalance >= units,
      `Você não possui saldo de folgas suficiente para este pedido. Saldo disponível: ${employeeBalance} folga(s), solicitado: ${units}.`,
    );
  }

  await validateTimeOffPolicies({
    profile,
    employee,
    start,
    end,
    current,
    approving: intendedStatus === APP.status.approved,
    type,
  });
  return {
    ...(current || {}),
    ...payload,
    FolgaID: current?.FolgaID || payload.FolgaID || uuid(),
    FuncionarioID: employee.FuncionarioID,
    NomeFuncionario: employee.Nome,
    EmailFuncionario: employee.Email,
    LojaID: employee.LojaID,
    NomeLoja: employee.NomeLoja,
    DataInicio: start,
    DataFim: end,
    FolgaFixaSubstituidaData: replacedFixedDate,
    TipoFolga: type,
    Periodo: period,
    Motivo: String(payload.Motivo || payload.motivo || ""),
    DocumentoID: payload.DocumentoID || payload.documentoId || current?.DocumentoID || "",
    DocumentoUrl: payload.DocumentoUrl || payload.documentoUrl || current?.DocumentoUrl || "",
    CRM: payload.CRM || payload.crm || current?.CRM || "",
    Origem: employeeRequest ? "Pedido do funcionário" : payload.Origem || "Manual",
    Status: intendedStatus,
    SolicitadoPor: current?.SolicitadoPor || profile.Email,
    DataSolicitacao: current?.DataSolicitacao || nowIso(),
    DataCriacao: current?.DataCriacao || nowIso(),
    DataAtualizacao: nowIso(),
  };
};

const timeOffDecision = async (id, approved, observation = "") => {
  const profile = await runtime.requireProfile();
  requireManager(profile);
  const current = await runtime.getById("Folgas", id);
  assert(current, "Pedido de folga não encontrado.");
  scopeRecord(profile, current);
  assert(
    current.Status === APP.status.pending,
    "Somente pedidos pendentes podem receber uma decisão.",
  );
  let employeeEntry = null;
  let employee = null;
  if (approved) {
    employeeEntry = await employeeEntryForTimeOff(current, profile);
    employee = employeeEntry?.record
      ? {
          ...employeeEntry.record,
          FuncionarioID:
            employeeEntry.record.FuncionarioID ||
            current.FuncionarioID ||
            employeeEntry.storageKey,
        }
      : null;
    if (employeeEntry && employee) {
      employeeEntry = { ...employeeEntry, record: employee };
    }
    assert(
      employee,
      "Não foi possível aprovar: cadastro atual do funcionário não localizado. Corrija o vínculo e tente novamente.",
    );
    await validateTimeOffPolicies({
      profile,
      employee,
      start: current.DataInicio,
      end: current.DataFim || current.DataInicio,
      current,
      approving: true,
      type: current.TipoFolga,
    });
  }
  let updated = await runtime.patch("Folgas", id, {
    ...(employee
      ? {
          FuncionarioID: employee.FuncionarioID,
          NomeFuncionario: employee.Nome || current.NomeFuncionario,
          EmailFuncionario: employee.Email || current.EmailFuncionario,
          LojaID: employee.LojaID || current.LojaID,
          NomeLoja: employee.NomeLoja || current.NomeLoja,
        }
      : {}),
    Status: approved ? APP.status.approved : APP.status.rejected,
    SaldoFolgasStatus: approved ? "Processando" : "Não aplicável",
    AprovadoPor: profile.Email,
    DataAprovacao: nowIso(),
    ObservacaoAprovacao: String(observation || ""),
    DataAtualizacao: nowIso(),
  });
  const isMedical = String(updated.TipoFolga || "").toLowerCase().includes("atestado");
  if (approved) {
    try {
      await reconcileTimeOffBalance(updated, profile, employeeEntry);
      updated = await runtime.patch("Folgas", id, {
        SaldoFolgasStatus: "Aplicado",
        SaldoFolgasErro: "",
        SaldoFolgasUltimaTentativa: nowIso(),
      });
    } catch (error) {
      updated = await runtime
        .patch("Folgas", id, {
          SaldoFolgasStatus: "Pendente",
          SaldoFolgasErro: String(error?.message || error).slice(0, 180),
          SaldoFolgasUltimaTentativa: nowIso(),
        })
        .catch(() => updated);
      console.warn(
        `Folga ${updated.FolgaID} aprovada; ajuste de saldo será reconciliado automaticamente:`,
        error.message,
      );
    }

    if (isMedical) {
      // Abono automático das faltas no período do atestado (CLT / Portaria 671)
      const days = dateRange(updated.DataInicio, updated.DataFim || updated.DataInicio);
      for (const day of days) {
        const justId = `${updated.FuncionarioID}__${day}`;
        const existingJust = await runtime.getById("JustificativasPonto", justId).catch(() => null);
        await runtime.upsert("JustificativasPonto", {
          ...(existingJust || {}),
          JustificativaPontoID: justId,
          FuncionarioID: updated.FuncionarioID,
          NomeFuncionario: updated.NomeFuncionario,
          LojaID: updated.LojaID,
          NomeLoja: updated.NomeLoja,
          Data: day,
          Tipo: "Atestado",
          Observacao: `Atestado médico aprovado (Folga ID: ${id})`,
          DocumentoUrl: updated.DocumentoUrl || "",
          DocumentoID: updated.DocumentoID || "",
          Status: "Aprovada",
          DataCriacao: existingJust?.DataCriacao || nowIso(),
          DataAtualizacao: nowIso(),
          JustificadoPor: profile.Email,
        });
      }
      if (updated.DocumentoID) {
        await runtime.patch("Documentos", updated.DocumentoID, {
          Status: "Aprovado",
          AprovadoPor: profile.Email,
          DataAprovacao: nowIso(),
          DataAtualizacao: nowIso(),
        }).catch(() => {});
      }
    }
  } else if (isMedical && updated.DocumentoID) {
    await runtime.patch("Documentos", updated.DocumentoID, {
      Status: "Rejeitado",
      ObservacaoRejeicao: String(observation || ""),
      RejeitadoPor: profile.Email,
      DataRejeicao: nowIso(),
      DataAtualizacao: nowIso(),
    }).catch(() => {});
  }

  const obsText = updated.ObservacaoDecisao ? ` Motivo: ${updated.ObservacaoDecisao}` : "";
  const notifSubject = isMedical
    ? (approved ? "Atestado médico aprovado" : "Atestado médico rejeitado")
    : (approved ? "Folga aprovada" : "Folga rejeitada");
  const notifMsg = isMedical
    ? (approved
        ? `Seu atestado médico de ${updated.DataInicio}${updated.DataFim && updated.DataFim !== updated.DataInicio ? " até " + updated.DataFim : ""} foi aprovado e as faltas no período foram abonadas!`
        : `Seu atestado médico para ${updated.DataInicio} foi rejeitado.${obsText}`)
    : (approved
        ? `Seu pedido de folga para ${updated.DataInicio} foi aprovado!`
        : `Seu pedido de folga para ${updated.DataInicio} foi rejeitado.${obsText}`);

  await createNotification({
    employeeId: updated.FuncionarioID,
    email: updated.EmailFuncionario,
    storeId: updated.LojaID,
    subject: notifSubject,
    message: notifMsg,
    type: isMedical ? "Atestado" : "Folga",
    relatedId: id,
    severity: approved ? "success" : "warning",
  }).catch((error) =>
    console.warn("Notificação da decisão não gravada:", error.message),
  );
  await audit(
    approved ? "Aprovar folga" : "Rejeitar folga",
    "Folgas",
    id,
    { before: current, after: updated },
  );
  return updated;
};

const preferredWeekdayIndex = (value) => {
  const normalized = String(value || "").toLowerCase();
  const names = [
    "domingo",
    "segunda",
    "terça",
    "quarta",
    "quinta",
    "sexta",
    "sábado",
  ];
  const index = names.findIndex((name) => normalized.startsWith(name.slice(0, 5)));
  return index >= 0 ? index : null;
};

async function simulateSchedule(payload) {
  const profile = await runtime.requireProfile();
  requireManager(profile);
  const employees = (await runtime.list("Funcionarios", { profile })).filter(
    (item) =>
      asBoolean(item.Ativo) &&
      String(item.LojaID) === String(payload.LojaID || profile.LojaID),
  );
  const start = String(payload.DataInicio || "");
  const end = String(payload.DataFim || start);
  const days = dateRange(start, end);
  const used = {};
  const maximum = Math.max(1, Number(payload.MaximoPorDia || 1));
  return employees.map((employee, index) => {
    const preferredDays = [
      preferredWeekdayIndex(employee.DiaFolgaPreferencial),
      preferredWeekdayIndex(employee.SegundoDiaFolgaPreferencial),
    ].filter((dayIdx, pos, arr) => dayIdx !== null && arr.indexOf(dayIdx) === pos);
    const hasPreferred = preferredDays.length > 0;
    const candidates = days.filter((day) => {
      const weekday = new Date(`${day}T12:00:00`).getDay();
      return (
        (!hasPreferred || preferredDays.includes(weekday)) &&
        (asBoolean(payload.PermitirFimDeSemana) || ![0, 6].includes(weekday)) &&
        Number(used[day] || 0) < maximum
      );
    });
    const fallback = days.filter(
      (day) => Number(used[day] || 0) < maximum,
    );
    const day =
      candidates[index % Math.max(1, candidates.length)] ||
      fallback[index % Math.max(1, fallback.length)] ||
      days[index % Math.max(1, days.length)];
    used[day] = Number(used[day] || 0) + 1;
    return {
      FuncionarioID: employee.FuncionarioID,
      Funcionario: employee.Nome,
      NomeFuncionario: employee.Nome,
      LojaID: employee.LojaID,
      DataSugerida: day,
      DataInicio: day,
      DataFim: day,
      FolgaFixa: hasPreferred,
      SaldoAntes: Number(employee.SaldoFolgas || 0),
      Pontuacao: Math.max(10, 100 - Number(used[day] || 1) * 5),
      MotivoEscolha: hasPreferred
        ? "Preferência de folga fixa 5x2 respeitada"
        : "Distribuição equilibrada na equipe",
    };
  });
}

const MEDICAL_MAX_BASE64_CHARS = 8 * 1024 * 1024;

export async function confirmMedicalCommit(operation, timeoutMs = 20000) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("O envio ainda não foi confirmado pelo servidor. Consulte Documentos antes de reenviar; mantenha este formulário para repetir com o mesmo identificador.")), timeoutMs);
  });
  try { return await Promise.race([Promise.resolve().then(operation), deadline]); }
  finally { clearTimeout(timer); }
}


const medicalDate = (value, message) => {
  assert(/^\d{4}-\d{2}-\d{2}$/.test(value), message);
  const date = new Date(`${value}T12:00:00.000Z`);
  assert(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value, message);
  return date;
};

const medicalAttachmentFingerprint = async (base64, url, driveMeta = {}) => {
  assert(base64 || url, "É obrigatório anexar a foto ou PDF do atestado.");
  assert(!url || /^https:\/\//i.test(url), "Informe um link HTTPS válido para o atestado.");
  if (!base64) {
    const precomputedHash = String(driveMeta.sha256 || "").trim().toLowerCase();
    if (/^[a-f0-9]{64}$/.test(precomputedHash)) {
      return {
        hash: precomputedHash,
        mimeType: String(driveMeta.mimeType || "application/octet-stream").trim() || "application/octet-stream",
        bytes: Number(driveMeta.bytes || 0),
        method: "SHA256_BINARIO_DRIVE",
      };
    }
    // A URL fingerprint describes the reference, not the remote file contents.
    return {
      hash: await sha256Hex(`url:${url}`),
      mimeType: String(driveMeta.mimeType || "referencia-url").trim() || "referencia-url",
      bytes: Number(driveMeta.bytes || 0),
      method: "SHA256_REFERENCIA_URL",
    };
  }
  const dataUrl = base64.match(/^data:([^;,]+);base64,([\s\S]+)$/i);
  assert(!base64.startsWith("data:") || dataUrl, "O anexo do atestado está em formato inválido.");
  const mimeType = dataUrl ? dataUrl[1].toLowerCase() : "application/octet-stream";
  assert(/^(application\/(pdf|octet-stream)|image\/(jpeg|png|webp|gif|heic|heif|tiff|bmp))$/.test(mimeType),
    "Anexe uma foto ou um PDF válido do atestado.");
  const content = (dataUrl ? dataUrl[2] : base64).replace(/\s/g, "");
  assert(content.length <= MEDICAL_MAX_BASE64_CHARS,
    "O anexo do atestado ultrapassa 6 MB. Escolha um arquivo menor; nenhum documento foi salvo.");
  assert(content && /^[A-Za-z0-9+/]+={0,2}$/.test(content) && content.length % 4 !== 1,
    "O anexo do atestado está incompleto ou inválido. Selecione o arquivo novamente.");
  let decoded;
  try { decoded = atob(content); } catch (_) {
    throw new Error("O anexo do atestado está incompleto ou inválido. Selecione o arquivo novamente.");
  }
  const bytes = Uint8Array.from(decoded, (char) => char.charCodeAt(0));
  return { hash: await sha256Hex(bytes), mimeType, bytes: bytes.byteLength, method: "SHA256_BINARIO" };
};

export function createBaseHandlers() {
  return {
    async loginUser(args) {
      const payload = args[0] || {};
      const shouldRemember =
        payload.remember === undefined && payload.ManterConectado === undefined
          ? true
          : asBoolean(payload.remember || payload.ManterConectado);
      const user = await runtime.login(
        payload.email || payload.Email,
        payload.senha || payload.password || payload.Senha,
        shouldRemember,
      );
      const data = await bootstrap({ fast: true });
      const token = await user.getIdToken();
      return success(
        {
          token,
          sessionToken: token,
          user: data.user,
          rememberPersisted: shouldRemember,
          rememberExpiresAt: shouldRemember
            ? Date.now() + 180 * 24 * 60 * 60 * 1000
            : 0,
          bootstrap: data,
        },
        "Login realizado.",
      );
    },

    async loginGoogleUser(args) {
      const payload = args[0] || {};
      const shouldRemember = payload.remember !== false;
      const user = await runtime.loginWithGoogle(shouldRemember);
      if (!user) {
        return success({ redirecting: true }, "Redirecionando para login com o Google...");
      }
      const data = await bootstrap({ fast: true });
      const token = await user.getIdToken();
      return success(
        {
          token,
          sessionToken: token,
          user: data.user,
          rememberPersisted: shouldRemember,
          rememberExpiresAt: shouldRemember
            ? Date.now() + 180 * 24 * 60 * 60 * 1000
            : 0,
          bootstrap: data,
        },
        "Login com Google realizado com sucesso.",
      );
    },

    async perfilObter() {
      const profile = await runtime.requireProfile();
      return success(profile);
    },

    async getProfile() {
      const profile = await runtime.requireProfile();
      return success(profile);
    },

    async linkGoogleAccount() {
      const res = await runtime.linkGoogleAccount();
      const data = await bootstrap();
      return success(
        {
          ...res,
          user: data.user,
        },
        "Conta Google vinculada com sucesso! A partir de agora, entre com o Google.",
      );
    },

    async logoutUser() {
      await runtime.logout();
      return success({}, "Sessão encerrada.");
    },

    async requestPasswordReset(args) {
      await runtime.sendPasswordReset(args[0]?.email || args[0]?.Email);
      return success({}, "E-mail de redefinição enviado.");
    },

    async confirmPasswordReset() {
      throw new Error(
        "Use o link seguro enviado pelo Firebase para concluir a redefinição.",
      );
    },

    async getBootstrapDataWithSession(args) {
      const [payload] = dropClientToken(args);
      return success(await bootstrap({ fast: payload?.fast === true && payload?.forceRefresh !== true }), "Aplicação carregada.");
    },

    async getDashboardData() {
      const data = await bootstrap();
      return success(data.dashboard, "Dashboard carregado.");
    },

    async acknowledgeMonthlyLeaveReward(args) {
      const profile = await runtime.requireProfile();
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const month = String(payload.month || payload.competencia || "");
      assert(/^\d{4}-\d{2}$/.test(month), "Competência mensal inválida.");
      const employees = await runtime.list("Funcionarios", { profile });
      const employee = currentEmployeeFrom(employees, profile);
      assert(employee?.FuncionarioID, "Funcionário não encontrado.");
      const movementId = `credito-mensal-${employee.FuncionarioID}-${month}`;
      const noticeId = monthlyLeaveRewardNoticeId(
        employee.FuncionarioID,
        month,
      );
      const notice = await runtime.getById("Notificacoes", noticeId);
      assert(
        Number(employee.SaldoFolgasLancamentos?.[movementId]?.Delta || 0) ===
          1 ||
          String(notice?.DestinatarioID || "") ===
            String(employee.FuncionarioID),
        "A folga extra deste mês ainda não foi creditada.",
      );
      const receiptId = monthlyLeaveRewardReceiptId(
        employee.FuncionarioID,
        month,
      );
      const existing = await runtime.getById(
        "ComunicadosLeituras",
        receiptId,
      );
      if (existing) {
        if (notice && notice.Status !== "Lida") {
          await runtime
            .patch("Notificacoes", noticeId, {
              Status: "Lida",
              DataLeitura: nowIso(),
              LidoPor: profile.Email || "",
            })
            .catch(() => {});
        }
        return success(existing, "Aviso já visualizado.");
      }
      const saved = await runtime.upsert("ComunicadosLeituras", {
        LeituraID: receiptId,
        ComID: `folga-extra-aviso-v3-${month}`,
        FuncionarioID: employee.FuncionarioID,
        LojaID: employee.LojaID || profile.LojaID || "",
        Tipo: "Folga extra mensal",
        Competencia: month,
        LidoEm: nowIso(),
        UserAgent: String(globalThis.navigator?.userAgent || "").slice(0, 300),
      });
      if (notice) {
        await runtime
          .patch("Notificacoes", noticeId, {
            Status: "Lida",
            DataLeitura: nowIso(),
            LidoPor: profile.Email || "",
          })
          .catch(() => {});
      }
      return success(saved, "Aviso visualizado.");
    },

    async acknowledgeHolidayLeaveReward(args) {
      const profile = await runtime.requireProfile();
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const holidayId = String(payload.holidayId || payload.FeriadoID || "");
      assert(holidayId, "Feriado inválido.");
      const employees = await runtime.list("Funcionarios", { profile });
      const employee = currentEmployeeFrom(employees, profile);
      assert(employee?.FuncionarioID, "Funcionário não encontrado.");
      const movementId = holidayLeaveCreditMovementId(
        employee.FuncionarioID,
        holidayId,
      );
      const noticeId = holidayLeaveRewardNoticeId(
        employee.FuncionarioID,
        holidayId,
      );
      const notice = await runtime.getById("Notificacoes", noticeId);
      assert(
        Number(employee.SaldoFolgasLancamentos?.[movementId]?.Delta || 0) ===
          1 ||
          String(notice?.DestinatarioID || "") ===
            String(employee.FuncionarioID),
        "A folga extra deste feriado ainda não foi creditada.",
      );
      const receiptId = holidayLeaveRewardReceiptId(
        employee.FuncionarioID,
        holidayId,
      );
      const existing = await runtime.getById(
        "ComunicadosLeituras",
        receiptId,
      );
      if (existing) {
        if (notice && notice.Status !== "Lida") {
          await runtime
            .patch("Notificacoes", noticeId, {
              Status: "Lida",
              DataLeitura: nowIso(),
              LidoPor: profile.Email || "",
            })
            .catch(() => {});
        }
        return success(existing, "Aviso já visualizado.");
      }
      const saved = await runtime.upsert("ComunicadosLeituras", {
        LeituraID: receiptId,
        ComID: holidayLeaveRewardReceiptBaseId(holidayId),
        FuncionarioID: employee.FuncionarioID,
        LojaID: employee.LojaID || profile.LojaID || "",
        Tipo: "Folga extra de feriado",
        FeriadoID: holidayId,
        LidoEm: nowIso(),
        UserAgent: String(globalThis.navigator?.userAgent || "").slice(0, 300),
      });
      if (notice) {
        await runtime
          .patch("Notificacoes", noticeId, {
            Status: "Lida",
            DataLeitura: nowIso(),
            LidoPor: profile.Email || "",
          })
          .catch(() => {});
      }
      return success(saved, "Aviso do feriado visualizado.");
    },

    async getStores() {
      return success(await runtime.list("Lojas"));
    },

    async listarLojas() {
      return this.getStores();
    },

    async createStore(args) {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const payload = args[0] || {};
      assert(String(payload.NomeLoja || "").trim(), "Informe o nome da loja.");
      const saved = await runtime.upsert(
        "Lojas",
        normalizeStore(payload, null, profile),
      );
      await audit("Criar loja", "Lojas", saved.LojaID, { after: saved });
      return success(saved, "Loja criada.");
    },

    async updateStore(args) {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const [id, payload] = args;
      const current = await runtime.getById("Lojas", id);
      assert(current, "Loja não encontrada.");
      const saved = await runtime.upsert(
        "Lojas",
        normalizeStore(payload || {}, current, profile),
      );
      await audit("Atualizar loja", "Lojas", id, {
        before: current,
        after: saved,
      });
      return success(saved, "Loja atualizada.");
    },

    async disableStore(args) {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const saved = await runtime.patch("Lojas", args[0], {
        Ativa: false,
        DataAtualizacao: nowIso(),
      });
      return success(saved, "Loja desativada.");
    },

    async activateStore(args) {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const saved = await runtime.patch("Lojas", args[0], {
        Ativa: true,
        DataAtualizacao: nowIso(),
      });
      return success(saved, "Loja ativada.");
    },

    async getEmployees() {
      return success(await runtime.list("Funcionarios"));
    },

    async createEmployee(args) {
      const profile = await runtime.requireProfile();
      requireManager(profile);
      const values = dropClientToken(args);
      const rawPayload = values[0] || {};
      const balanceReason = String(rawPayload.MotivoSaldoFolgas || "").trim();
      const payload = { ...rawPayload };
      delete payload.MotivoSaldoFolgas;
      assert(String(payload.Nome || "").trim(), "Informe o nome.");
      assert(normalizeEmail(payload.Email), "Informe um e-mail válido.");
      const normalized = await normalizeEmployee(payload, null, profile);
      const initialBalance = Math.round(Number(normalized.SaldoFolgas || 0) * 100) / 100;
      const now = nowIso();
      if (initialBalance !== 0) {
        const initMovId = `saldo-inicial-${normalized.FuncionarioID}`;
        normalized.SaldoFolgasLancamentos = {
          ...(normalized.SaldoFolgasLancamentos || {}),
          [initMovId]: {
            Delta: initialBalance,
            Tipo: "Saldo inicial cadastrado",
            Motivo: balanceReason || "Folgas informadas no cadastro inicial",
            CriadoPor: profile.Email || "",
            DataAtualizacao: now,
          },
        };
      }
      const saved = await runtime.upsert("Funcionarios", normalized);
      if (initialBalance !== 0) {
        const initMovId = `saldo-inicial-${saved.FuncionarioID}`;
        await runtime
          .upsert("MovimentosSaldoFolgas", {
            MovimentoID: initMovId,
            FuncionarioID: saved.FuncionarioID,
            NomeFuncionario: saved.Nome || "",
            LojaID: saved.LojaID || "",
            Tipo: "Saldo inicial cadastrado",
            Motivo: balanceReason || "Folgas informadas no cadastro inicial",
            Competencia: todayIso().slice(0, 7),
            ReferenciaID: saved.FuncionarioID,
            Delta: initialBalance,
            AjusteAplicado: initialBalance,
            SaldoAntes: 0,
            SaldoDepois: initialBalance,
            DataMovimento: now,
            CriadoPor: profile.Email || "",
            Status: "Aplicado",
          })
          .catch(() => {});
      }
      await audit("Criar funcionário", "Funcionarios", saved.FuncionarioID, {
        after: saved,
      });
      return success(saved, "Funcionário criado.");
    },

    async updateEmployee(args) {
      const profile = await runtime.requireProfile();
      requireManager(profile);
      const [id, rawPayload] = args;
      const balanceReason = String(rawPayload?.MotivoSaldoFolgas || "").trim();
      const payload = { ...(rawPayload || {}) };
      delete payload.MotivoSaldoFolgas;
      const current = await runtime.getById("Funcionarios", id);
      assert(current, "Funcionário não encontrado.");
      scopeRecord(profile, current);
      const normalized = await normalizeEmployee(payload, current, profile);
      const prevBal = Math.round(Number(current.SaldoFolgas || 0) * 100) / 100;
      const nextBal = Math.round(Number(normalized.SaldoFolgas || 0) * 100) / 100;
      const delta = Math.round((nextBal - prevBal) * 100) / 100;
      const now = nowIso();
      let manualMovId = "";
      if (delta !== 0) {
        manualMovId = `ajuste-manual-${uuid().slice(0, 12)}`;
        normalized.SaldoFolgasLancamentos = {
          ...(normalized.SaldoFolgasLancamentos || {}),
          [manualMovId]: {
            Delta: delta,
            Tipo: "Ajuste manual da gestão",
            Motivo:
              balanceReason ||
              (delta > 0
                ? "Crédito manual adicionado pela gestão"
                : "Ajuste manual de saldo pela gestão"),
            CriadoPor: profile.Email || "",
            DataAtualizacao: now,
          },
        };
      }
      const saved = await runtime.upsert("Funcionarios", normalized);
      if (delta !== 0 && manualMovId) {
        await runtime
          .upsert("MovimentosSaldoFolgas", {
            MovimentoID: manualMovId,
            FuncionarioID: saved.FuncionarioID,
            NomeFuncionario: saved.Nome || "",
            LojaID: saved.LojaID || "",
            Tipo: "Ajuste manual da gestão",
            Motivo:
              balanceReason ||
              (delta > 0
                ? "Crédito manual adicionado pela gestão"
                : "Ajuste manual de saldo pela gestão"),
            Competencia: todayIso().slice(0, 7),
            ReferenciaID: saved.FuncionarioID,
            Delta: delta,
            AjusteAplicado: delta,
            SaldoAntes: prevBal,
            SaldoDepois: nextBal,
            DataMovimento: now,
            CriadoPor: profile.Email || "",
            Status: "Aplicado",
          })
          .catch(() => {});
      }
      await audit("Atualizar funcionário", "Funcionarios", id, {
        before: current,
        after: saved,
      });
      return success(saved, "Funcionário atualizado.");
    },

    async getEmployeeLeaveBalanceDetails(args) {
      const profile = await runtime.requireProfile();
      const values = dropClientToken(args);
      const payload = values[0];
      const requestedId =
        typeof payload === "string"
          ? payload
          : String(
              payload?.funcionarioId ||
                payload?.FuncionarioID ||
                profile.FuncionarioID ||
                "",
            ).trim();
      assert(requestedId, "Funcionário não informado.");
      const employee = await runtime.getById("Funcionarios", requestedId);
      assert(employee, "Funcionário não encontrado.");
      scopeRecord(profile, employee);
      const [movements, timeOff] = await Promise.all([
        runtime.list("MovimentosSaldoFolgas", { profile }).catch(() => []),
        runtime.list("Folgas", { profile }).catch(() => []),
      ]);
      const details = buildEmployeeLeaveBalanceDetails({
        employee,
        movements,
        timeOff: (timeOff || []).filter(
          (row) => String(row?.FuncionarioID || "") === String(employee.FuncionarioID),
        ),
      });
      return success(details, "Extrato de folgas carregado.");
    },

    async disableEmployee(args) {
      const profile = await runtime.requireProfile();
      requireManager(profile);
      const id = args[0];
      const saved = await runtime.patch("Funcionarios", id, {
        Ativo: false,
        DataAtualizacao: nowIso(),
      });
      const access = (await runtime.listAccess()).find(
        (item) => item.FuncionarioID === id,
      );
      if (access) {
        await runtime.saveAccess(access.UsuarioID, {
          ...access,
          Ativo: false,
          DataAtualizacao: nowIso(),
        });
      }
      return success(saved, "Funcionário desativado.");
    },

    async activateEmployee(args) {
      const profile = await runtime.requireProfile();
      requireManager(profile);
      const id = args[0];
      const saved = await runtime.patch("Funcionarios", id, {
        Ativo: true,
        DataAtualizacao: nowIso(),
      });
      const access = (await runtime.listAccess()).find(
        (item) => item.FuncionarioID === id,
      );
      if (access) {
        await runtime.saveAccess(access.UsuarioID, {
          ...access,
          Ativo: true,
          DataAtualizacao: nowIso(),
        });
      }
      return success(saved, "Funcionário ativado.");
    },

    async deleteEmployee(args) {
      const profile = await runtime.requireProfile();
      requireManager(profile);
      const payload = args[0];
      const id =
        typeof payload === "object" && payload !== null
          ? payload.funcionarioId || payload.FuncionarioID || payload.id
          : payload;
      assert(id, "ID do funcionário não informado.");

      const current = await runtime.getById("Funcionarios", id);
      assert(current, "Funcionário não encontrado.");
      scopeRecord(profile, current);

      await runtime.delete("Funcionarios", id);

      const accessList = await runtime.listAccess();
      const access = accessList.find(
        (item) =>
          String(item.FuncionarioID) === String(id) ||
          String(item.funcionarioId) === String(id),
      );
      if (access && access.UsuarioID) {
        await runtime.deleteAccess(access.UsuarioID).catch(() => {});
      }

      const schedules = await runtime.list("JornadasPonto").catch(() => []);
      const schedule = schedules.find(
        (s) => String(s.FuncionarioID) === String(id),
      );
      if (schedule && schedule.JornadaID) {
        await runtime
          .delete("JornadasPonto", schedule.JornadaID)
          .catch(() => {});
      }

      await audit("Excluir funcionário", "Funcionarios", id, {
        before: current,
        after: null,
      }).catch(() => {});

      return success(
        { FuncionarioID: id },
        "Funcionário excluído definitivamente.",
      );
    },

    async getTimeOffRecords(args) {
      const options = args && typeof args[0] === "object" ? args[0] : {};
      if (options.forceRefresh) {
        runtime.invalidateTableCache("Folgas");
      }
      return success(await runtime.list("Folgas", options));
    },

    async validateTimeOffRequest(args) {
      const payload = args[0] || {};
      await createOrUpdateTimeOff(payload);
      return success({ valid: true }, "Pedido válido.");
    },

    async createTimeOff(args) {
      const profile = await runtime.requireProfile();
      const saved = await runtime.upsert(
        "Folgas",
        await createOrUpdateTimeOff(args[0] || {}),
      );
      if (isManager(profile)) {
        try {
          await reconcileTimeOffBalance(saved, profile);
        } catch (error) {
          await runtime.delete("Folgas", saved.FolgaID).catch(() => {});
          throw error;
        }
      }
      await audit("Criar folga", "Folgas", saved.FolgaID, { after: saved });
      return success(saved, "Folga criada.");
    },

    async createEmployeeTimeOffRequest(args) {
      const values = dropClientToken(args);
      const saved = await runtime.upsert(
        "Folgas",
        await createOrUpdateTimeOff(values[0] || {}),
      );
      await audit("Solicitar folga", "Folgas", saved.FolgaID, {
        after: saved,
      });
      createNotification({
        storeId: saved.LojaID,
        subject: "Nova solicitação de folga",
        message: `${saved.NomeFuncionario || "Colaborador"} solicitou folga para ${saved.DataInicio}. Acesse o Gestão de Folgas para avaliar.`,
        type: "Folga",
        relatedId: saved.FolgaID,
        severity: "info",
      }).catch(() => {});
      return success(saved, "Pedido de folga enviado.");
    },

    async updateTimeOff(args) {
      const [id, payload] = args;
      const profile = await runtime.requireProfile();
      const current = await runtime.getById("Folgas", id);
      assert(current, "Folga não encontrada.");
      scopeRecord(profile, current);
      if (!isManager(profile)) {
        assert(
          current.Status === APP.status.pending,
          "Somente pedidos pendentes podem ser alterados pelo funcionário.",
        );
        assert(
          !payload?.Status ||
            [APP.status.pending, APP.status.cancelled].includes(payload.Status),
          "O funcionário não pode aprovar nem reabrir o próprio pedido.",
        );
      }
      const saved = await runtime.upsert(
        "Folgas",
        await createOrUpdateTimeOff(payload || {}, current),
      );
      if (isManager(profile)) {
        try {
          await reconcileTimeOffBalance(saved, profile);
        } catch (error) {
          await runtime.upsert("Folgas", current).catch(() => {});
          throw error;
        }
      }
      await audit("Atualizar folga", "Folgas", id, {
        before: current,
        after: saved,
      });
      return success(saved, "Folga atualizada.");
    },

    async cancelTimeOff(args) {
      const [id, reason] = args;
      const profile = await runtime.requireProfile();
      const current = await runtime.getById("Folgas", id);
      assert(current, "Folga não encontrada.");
      scopeRecord(profile, current);
      if (!isManager(profile)) {
        assert(
          current.Status === APP.status.pending,
          "Somente pedidos pendentes podem ser cancelados pelo funcionário.",
        );
      }
      const saved = await runtime.patch("Folgas", id, {
        Status: APP.status.cancelled,
        CanceladoPor: profile.Email,
        DataCancelamento: nowIso(),
        MotivoCancelamento: String(reason || ""),
        DataAtualizacao: nowIso(),
      });
      if (isManager(profile)) {
        try {
          await reconcileTimeOffBalance(saved, profile);
        } catch (error) {
          await runtime.upsert("Folgas", current).catch(() => {});
          throw error;
        }
      }
      await audit("Cancelar folga", "Folgas", id, {
        before: current,
        after: saved,
      });
      return success(saved, "Folga cancelada.");
    },

    async approveTimeOff(args) {
      return success(
        await timeOffDecision(args[0], true, args[1]),
        "Pedido aprovado.",
      );
    },

    async rejectTimeOff(args) {
      return success(
        await timeOffDecision(args[0], false, args[1]),
        "Pedido rejeitado.",
      );
    },

    async decideTimeOffWithSession(args) {
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const approved =
        String(payload.acao || "").toLowerCase() === "aprovar" ||
        payload.approved === true;
      return success(
        await timeOffDecision(
          payload.folgaId || payload.FolgaID || payload.id,
          approved,
          payload.observacao || payload.ObservacaoAprovacao,
        ),
        approved ? "Pedido aprovado." : "Pedido rejeitado.",
      );
    },

    async submitMedicalCertificate(args) {
      const profile = await runtime.requireProfile();
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const employeeRequest =
    role(profile).includes("funcion") ||
    role(profile).includes("chefe de cozinha");

      const employeeId = employeeRequest
        ? profile.FuncionarioID
        : (payload.funcionarioId || payload.FuncionarioID || profile.FuncionarioID);
      assert(employeeId, "Identificação do funcionário é obrigatória.");

      const employee = await runtime.getById("Funcionarios", employeeId);
      assert(employee && asBoolean(employee.Ativo), "Funcionário não encontrado ou inativo.");
      scopeRecord(profile, employee);

      const start = String(payload.dataInicio || payload.DataInicio || "").trim();
      const end = String(payload.dataFim || payload.DataFim || start).trim();
      const startDate = medicalDate(start, "Informe a data inicial válida.");
      const endDate = medicalDate(end, "Informe a data final válida.");
      assert(end >= start, "A data final não pode ser anterior à data inicial.");
      const diasAbono = Math.round((endDate.getTime() - startDate.getTime()) / 86400000) + 1;
      assert(diasAbono <= 60, "O atestado não pode ultrapassar 60 dias.");

      const docUrl = String(payload.documentoUrl || payload.DocumentoUrl || "").trim();
      const docDriveFileId = String(payload.documentoDriveFileId || payload.ArquivoDriveFileID || "").trim();
      const docBase64 = docDriveFileId
        ? ""
        : String(payload.documentoBase64 || payload.base64 || payload.base64Data || "").trim();
      const attachment = await medicalAttachmentFingerprint(docBase64, docUrl, {
        sha256: payload.documentoHash || payload.HashOriginalSHA256 || "",
        mimeType: payload.documentoMimeType || payload.ArquivoMimeType || "",
        bytes: payload.documentoBytes || payload.ArquivoTamanhoBytes || 0,
      });
      const requestId = String(payload.requestId || "").trim().toLowerCase();
      assert(!requestId || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(requestId),
        "Identificador do envio inválido. Reabra o formulário do atestado.");
      const receiptKey = requestId ? await sha256Hex(JSON.stringify([String(employee.FuncionarioID), requestId])) : uuid();
      const docId = `DOC_ATESTADO_${receiptKey}`;
      const folgaId = `ATESTADO_${receiptKey}`;
      const submittedAt = nowIso();
      const crm = String(payload.crm || payload.CRM || "").trim();
      const observation = String(payload.motivo || payload.Motivo || "").trim();
      if (requestId) {
        // A retry can acknowledge an already approved pair, but must never
        // rewrite its status or mistake an optimistic SDK cache for a receipt.
        const [existingDoc, existingLeave] = await Promise.all([
          runtime.getByIdFromServer("Documentos", docId),
          runtime.getByIdFromServer("Folgas", folgaId),
        ]);
        if (existingDoc || existingLeave) {
          assert(existingDoc && existingLeave,
            "Já existe um envio incompleto com este identificador. Solicite a conferência da gerência antes de reenviar.");
          assert(String(existingDoc.FuncionarioID) === String(employee.FuncionarioID) &&
            String(existingLeave.FuncionarioID) === String(employee.FuncionarioID) &&
            String(existingDoc.LojaID) === String(employee.LojaID) && String(existingLeave.LojaID) === String(employee.LojaID) &&
            existingDoc.FolgaID === folgaId && existingLeave.DocumentoID === docId &&
            existingLeave.DataInicio === start && existingLeave.DataFim === end &&
            String(existingDoc.CRM || "") === crm && String(existingDoc.Observacao || "") === observation,
            "Este envio já foi recebido com outros dados. Reabra o formulário para enviar um novo atestado.");
          const previousAttachment = await medicalAttachmentFingerprint(String(existingDoc.ArquivoOriginalBase64 || ""), String(existingDoc.ArquivoUrl || ""));
          assert(previousAttachment.hash === attachment.hash && previousAttachment.method === attachment.method,
            "Este envio já foi recebido com outro anexo. Reabra o formulário para enviar um novo atestado.");
          return success({ documento: existingDoc, folga: existingLeave }, "Atestado já recebido. O registro original foi preservado.");
        }
      }

      // Build both records first; their links are committed in one atomic update.
      const docRecord = {
        DocumentoID: docId,
        DocID: docId,
        Titulo: `Atestado Médico (${start}${end !== start ? " até " + end : ""})`,
        Tipo: "Atestado Médico",
        OrigemTipo: "UPLOAD_COLABORADOR",
        Status: "Pendente",
        FuncionarioID: employee.FuncionarioID,
        NomeFuncionario: employee.Nome,
        CPFFuncionario: employee.CPF || "",
        LojaID: employee.LojaID,
        NomeLoja: employee.NomeLoja,
        DataEnvio: submittedAt,
        ArquivoUrl: docUrl,
        ArquivoDriveFileID: docDriveFileId,
        ArquivoStorage: docDriveFileId ? "Google Drive" : (docBase64 ? "Firebase" : ""),
        ArquivoOriginalBase64: docBase64,
        ArquivoMimeType: attachment.mimeType,
        ArquivoTamanhoBytes: attachment.bytes,
        HashOriginalSHA256: attachment.hash,
        HashOriginalMetodo: attachment.method,
        ...(requestId ? { RequestID: requestId } : {}),
        CRM: crm,
        Observacao: observation,
        FolgaID: folgaId,
        PeriodoAbono: `${start} a ${end}`,
        DiasAbono: diasAbono,
      };

      // Approval uses the linked leave request and never consumes ordinary leave balance.
      const folgaRecord = {
        FolgaID: folgaId,
        FuncionarioID: employee.FuncionarioID,
        NomeFuncionario: employee.Nome,
        EmailFuncionario: employee.Email,
        LojaID: employee.LojaID,
        NomeLoja: employee.NomeLoja,
        DataInicio: start,
        DataFim: end,
        TipoFolga: "Atestado Médico",
        Periodo: "Dia inteiro",
        Motivo: observation || "Atestado médico",
        CRM: crm,
        ...(requestId ? { RequestID: requestId } : {}),
        DocumentoID: docId,
        DocumentoUrl: docUrl,
        DiasAbono: diasAbono,
        Origem: "Portal do Colaborador - Atestado Médico",
        Status: APP.status.pending,
        SolicitadoPor: profile.Email,
        DataSolicitacao: submittedAt,
        DataCriacao: submittedAt,
        DataAtualizacao: submittedAt,
      };
      const saved = await confirmMedicalCommit(() => runtime.patchMany([
        { table: "Documentos", id: docId, createIfMissing: true, record: docRecord },
        { table: "Folgas", id: folgaId, createIfMissing: true, record: folgaRecord },
      ]));
      const savedDoc = saved?.[0] || docRecord;
      const savedFolga = saved?.[1] || folgaRecord;

      // Audit references only. Never replicate the medical file, CPF, diagnosis,
      // CRM or a potentially public medical URL into the general audit table.
      // Audit availability cannot turn a confirmed atomic commit into a failure.
      void audit("Enviar atestado médico", "Documentos", docId, {
        after: {
          DocumentoID: docId, FolgaID: folgaId, FuncionarioID: employee.FuncionarioID,
          LojaID: employee.LojaID, DataInicio: start, DataFim: end, DiasAbono: diasAbono,
          HashOriginalSHA256: attachment.hash, HashOriginalMetodo: attachment.method,
          ArquivoMimeType: attachment.mimeType, ArquivoTamanhoBytes: attachment.bytes,
        },
      }).catch(() => console.warn("Atestado salvo; não foi possível concluir a auditoria neste momento."));

      createNotification({
        storeId: savedFolga.LojaID,
        subject: "Novo atestado médico enviado",
        message: `${savedFolga.NomeFuncionario || "Colaborador"} enviou atestado médico de ${savedFolga.DataInicio} (${savedFolga.DiasAbono || 1} dia(s)). Acesse para homologar.`,
        type: "Atestado",
        relatedId: savedFolga.FolgaID,
        severity: "info",
      }).catch(() => {});

      return success(
        { documento: savedDoc, folga: savedFolga },
        "Atestado médico enviado com sucesso! Aguardando aprovação da gerência para abono das faltas.",
      );
    },

    async getHolidays() {
      return success(await runtime.list("Feriados"));
    },

    async createHoliday(args) {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const payload = args[0] || {};
      assert(
        String(payload.NomeFeriado || "").trim(),
        "Informe o nome do feriado.",
      );
      assert(
        /^\d{4}-\d{2}-\d{2}$/.test(String(payload.Data || "")),
        "Informe a data do feriado.",
      );
      const saved = await runtime.upsert("Feriados", {
        ...payload,
        FeriadoID: payload.FeriadoID || uuid(),
        Nacional: payload.Tipo === "Nacional",
        Regional: payload.Tipo === "Regional",
        Municipal: payload.Tipo === "Municipal",
        Ativo: payload.Ativo !== false,
        DataCriacao: nowIso(),
        CriadoPor: profile.Email,
      });
      const employees = await runtime.list("Funcionarios", { profile });
      const creditReport = await ensureHolidayLeaveCredits(
        profile,
        saved,
        employees,
      );
      await audit("Criar feriado", "Feriados", saved.FeriadoID, {
        after: saved,
        message: `Crédito de feriado confirmado para ${creditReport.confirmed} funcionário(s).`,
      });
      return success(
        { ...saved, CreditoFolgaRelatorio: creditReport },
        "Feriado criado com folga extra.",
      );
    },

    async updateHoliday(args) {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const [id, payload] = args;
      const current = await runtime.getById("Feriados", id);
      assert(current, "Feriado não encontrado.");
      const saved = await runtime.upsert("Feriados", {
        ...current,
        ...payload,
        FeriadoID: id,
      });
      if (saved.Ativo !== false) {
        const employees = await runtime.list("Funcionarios", { profile });
        await ensureHolidayLeaveCredits(profile, saved, employees);
      }
      return success(saved, "Feriado atualizado.");
    },

    async simulateAutomaticTimeOff(args) {
      const suggestions = await simulateSchedule(args[0] || {});
      return success(
        { suggestions, simulacao: suggestions },
        "Simulação concluída.",
      );
    },

    async simulateAutomaticTimeOffWithAI(args) {
      const suggestions = (await simulateSchedule(args[0] || {})).map(
        (item) => ({
          ...item,
          AnaliseIA: "Aprovado",
          ObservacaoIA:
            "Distribuição revisada localmente, sem enviar dados a serviços externos.",
        }),
      );
      return success({
        sugestoes: suggestions,
        resumoIA:
          "A escala foi revisada com regras locais para preservar o plano gratuito.",
        alertasIA: [],
      });
    },

    async generateAutomaticTimeOff(args) {
      const profile = await runtime.requireProfile();
      requireManager(profile);
      const suggestions = Array.isArray(args[1]) ? args[1] : [];
      const saved = [];
      for (const item of suggestions) {
        const record = await runtime.upsert(
          "Folgas",
          await createOrUpdateTimeOff({
            ...item,
            DataInicio: item.DataInicio || item.DataSugerida,
            DataFim: item.DataFim || item.DataSugerida,
            Origem: "Geração automática",
            Status: APP.status.approved,
          }),
        );
        await reconcileTimeOffBalance(record, profile);
        saved.push(record);
      }
      return success(saved, `${saved.length} folga(s) gerada(s).`);
    },

    async getAuditLogs() {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const rows = await runtime.list("Auditoria", { profile });
      return success(
        rows
          .sort((a, b) => String(b.DataHora).localeCompare(String(a.DataHora)))
          .slice(0, 500),
      );
    },

    async exportReportToCsv() {
      const profile = await runtime.requireProfile();
      const rows = await runtime.list("Folgas", { profile });
      const columns = [
        "FolgaID",
        "NomeFuncionario",
        "NomeLoja",
        "DataInicio",
        "DataFim",
        "TipoFolga",
        "Status",
        "Motivo",
      ];
      return success({
        url: csvDataUrl(rows, columns),
        name: "relatorio-folgas.csv",
      });
    },

    async exportReportToPdf() {
      throw new Error(
        "Use a opção de impressão do navegador e escolha “Salvar como PDF”.",
      );
    },

    async exportCalendarToPdf() {
      throw new Error("Use a versão de impressão do calendário.");
    },

    async getUsers() {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      return success(await runtime.listAccess());
    },

    async createUser(args) {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const values = dropClientToken(args);
      const payload = values[0] || {};
      assert(
        String(payload.Senha || "").length >= 10,
        "A senha inicial deve ter pelo menos 10 caracteres.",
      );
      const employee = payload.FuncionarioID
        ? await runtime.getById("Funcionarios", payload.FuncionarioID)
        : null;
      if (payload.FuncionarioID) {
        assert(employee, "Funcionário não encontrado.");
      }
      let saved = null;
      const uid = await runtime.createAuthUser(
        payload.Email,
        payload.Senha,
        async (createdUid) => {
          saved = {
            UsuarioID: createdUid,
            FuncionarioID: payload.FuncionarioID || "",
            Nome: payload.Nome || employee?.Nome || "",
            Email: normalizeEmail(payload.Email || employee?.Email),
            Perfil: payload.Perfil || employee?.Perfil || APP.profiles.employee,
            LojaID: payload.LojaID || employee?.LojaID || "",
            NomeLoja: employee?.NomeLoja || "",
            Cargo: employee?.Cargo || "",
            PrimeiroAcesso: payload.PrimeiroAcesso !== false,
            Ativo: payload.Ativo !== false,
            DataCriacao: nowIso(),
            DataAtualizacao: nowIso(),
          };
          let accessCreated = false;
          try {
            await runtime.saveAccess(createdUid, saved);
            accessCreated = true;
            if (employee) {
              await runtime.patch("Funcionarios", employee.FuncionarioID, {
                AuthUID: createdUid,
                Email: saved.Email,
                Perfil: saved.Perfil,
                ...(employee.DataCriacao ? {} : { DataCriacao: saved.DataCriacao }),
              });
            }
          } catch (error) {
            if (accessCreated) {
              await runtime.deleteAccess(createdUid).catch(() => {});
            }
            throw error;
          }
        },
      );
      await audit("Criar acesso", "Usuarios", uid, { after: saved });
      return success(saved, "Acesso criado.");
    },

    async updateUser(args) {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const values = dropClientToken(args);
      const [id, payload] = values;
      const current = await runtime.getAccess(id);
      assert(current, "Acesso não encontrado.");
      const saved = {
        ...current,
        ...payload,
        UsuarioID: id,
        // O administrador não consegue trocar com segurança o e-mail do
        // Firebase Auth de outra pessoa. Preserve o endereço já vinculado.
        Email: normalizeEmail(current.Email),
        Ativo: payload.Ativo !== false,
        DataAtualizacao: nowIso(),
      };
      delete saved.Senha;
      delete saved.EnviarRedefinicao;
      await runtime.saveAccess(id, saved);
      if (asBoolean(payload.EnviarRedefinicao)) {
        await runtime.sendPasswordReset(current.Email);
      }
      if (saved.FuncionarioID) {
        await runtime.patch("Funcionarios", saved.FuncionarioID, {
          Email: saved.Email,
          Perfil: saved.Perfil,
          LojaID: saved.LojaID,
          Ativo: saved.Ativo,
          DataAtualizacao: nowIso(),
        });
      }
      await audit("Atualizar acesso", "Usuarios", id, {
        before: current,
        after: saved,
      });
      return success(saved, "Acesso atualizado.");
    },

    async adminSendPasswordReset(args) {
      const profile = await runtime.requireProfile();
      requireAdmin(profile);
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const email = normalizeEmail(payload.email || payload.Email);
      assert(email, "E-mail não informado.");
      await runtime.sendPasswordReset(email);
      await audit("Enviar redefinição de senha", "Usuarios", email, { email });
      return success(
        { email },
        `Link seguro de redefinição de senha enviado para ${email}.`,
      );
    },

    async updateOwnProfile(args) {
      const profile = await runtime.requireProfile();
      const payload = args[0] || {};
      const email = normalizeEmail(payload.Email || profile.Email);
      const password =
        payload.NovaSenha || payload.novaSenha || payload.newPassword || "";
      if (password) {
        assert(password.length >= 10, "A nova senha deve ter 10 caracteres.");
        assert(
          password ===
            (payload.ConfirmarNovaSenha ||
              payload.confirmarNovaSenha ||
              payload.passwordConfirmation),
          "A confirmação da nova senha não confere.",
        );
      }
      const currentPassword =
        payload.SenhaAtual ||
        payload.senhaAtual ||
        payload.currentPassword ||
        "";
      assert(
        !password || email === normalizeEmail(profile.Email),
        "Altere o e-mail e a senha em etapas separadas.",
      );
      const saved = {
        ...profile,
        Email: email,
        AvatarID: /^avatar-(0[0-9]|1[01])$/.test(
          String(payload.AvatarID || ""),
        )
          ? String(payload.AvatarID)
          : profile.AvatarID || "avatar-00",
        FotoPerfil: "",
        PrimeiroAcesso: password ? false : profile.PrimeiroAcesso,
        DataAtualizacao: nowIso(),
      };
      await runtime.saveAccess(profile.UsuarioID, saved);
      try {
        await runtime.updateOwnAuth({
          email,
          password,
          currentPassword,
        });
      } catch (error) {
        await runtime.saveAccess(profile.UsuarioID, profile).catch(() => {});
        throw error;
      }
      if (saved.FuncionarioID) {
        await runtime
          .patch("Funcionarios", saved.FuncionarioID, {
            Email: email,
            AvatarID: saved.AvatarID,
            DataAtualizacao: nowIso(),
          })
          .catch((error) => {
            if (!isPermissionDenied(error)) {
              console.warn(
                "Cadastro administrativo não sincronizado:",
                error.message,
              );
            }
          });
      }
      return success(saved, "Perfil atualizado.");
    },

    async acknowledgePrivacyPolicy(args) {
      const profile = await runtime.requireProfile();
      const values = dropClientToken(args);
      const payload = values[0] || {};
      const now = nowIso();
      const version = String(
        payload.version || payload.PoliticaPrivacidadeVersao || "1.0",
      ).trim();
      const rubricBase64 = String(
        payload.signature ||
          payload.RubricaBase64 ||
          payload.PoliticaPrivacidadeAssinatura ||
          "",
      ).trim();

      const updateData = {
        PoliticaPrivacidadeCiente: true,
        PoliticaPrivacidadeData: now,
        PoliticaPrivacidadeVersao: version,
        PoliticaPrivacidadeAssinatura: rubricBase64,
        DataAtualizacao: now,
      };

      if (profile.UsuarioID) {
        try {
          await runtime.saveAccess(profile.UsuarioID, {
            ...profile,
            ...updateData,
          });
        } catch (error) {
          if (isPermissionDenied(error) && typeof runtime.patchAccess === "function") {
            await runtime.patchAccess(profile.UsuarioID, updateData).catch((patchErr) => {
              if (!isPermissionDenied(patchErr)) {
                console.warn("Aviso ao registrar ciência no acesso:", patchErr.message);
              }
            });
          } else if (!isPermissionDenied(error)) {
            console.warn("Aviso ao registrar ciência no acesso:", error.message);
          }
        }
      }

      let employeeId = profile.FuncionarioID || "";
      if (!employeeId && profile.Email) {
        try {
          const employees = await runtime.list("Funcionarios", { profile }).catch(() => []);
          const matched = currentEmployeeFrom(employees, profile);
          if (matched?.FuncionarioID) employeeId = matched.FuncionarioID;
        } catch (err) {
          console.warn("Aviso ao buscar funcionário correspondente:", err.message);
        }
      }

      if (employeeId) {
        await runtime
          .patch("Funcionarios", employeeId, {
            PoliticaPrivacidadeCiente: true,
            PoliticaPrivacidadeData: now,
            PoliticaPrivacidadeVersao: version,
            PoliticaPrivacidadeAssinatura: rubricBase64,
            DataAtualizacao: now,
          })
          .catch((error) => {
            if (!isPermissionDenied(error)) {
              console.warn(
                "Aviso ao registrar ciência no funcionário:",
                error.message,
              );
            }
          });
      }

      await audit(
        "Registro de ciência da Política de Privacidade",
        "Usuarios",
        profile.UsuarioID,
        {
          versao: version,
          data: now,
          temRubrica: Boolean(rubricBase64),
          dispositivo: String(payload.device || payload.dispositivo || ""),
        },
      );

      return success(
        {
          PoliticaPrivacidadeCiente: true,
          PoliticaPrivacidadeData: now,
          PoliticaPrivacidadeVersao: version,
        },
        "Ciência e assinatura da Política de Privacidade registradas com sucesso.",
      );
    },
  };
}

export { bootstrap, dropClientToken, isAdmin, isManager, requireAdmin, requireManager, scopeRecord };
