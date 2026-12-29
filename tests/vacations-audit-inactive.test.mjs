import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runtime } from "../src/core/runtime.js";
import { createAdvancedHandlers } from "../src/core/api-advanced.js";
import { createClockHandlers } from "../src/core/api-clock.js";
import { createPortalHandlers } from "../src/core/api-portal.js";
import { formatAuditDateTimeBR, isPortalEmployeeActive } from "../src/portal-gestao.js";

function withMockRuntime(db, profile, fn) {
  const backup = {
    requireProfile: runtime.requireProfile,
    list: runtime.list,
    listPeriods: runtime.listPeriods,
    getById: runtime.getById,
    upsert: runtime.upsert,
    patch: runtime.patch,
    create: runtime.create,
  };
  runtime.requireProfile = async () => profile;
  runtime.list = async (table) => [...(db[table] || [])];
  runtime.listPeriods = async (table) => [...(db[table] || [])];
  runtime.getById = async (table, id) =>
    (db[table] || []).find((row) =>
      Object.values(row || {}).some((v) => String(v) === String(id)),
    ) || null;
  runtime.upsert = async (table, record) => {
    if (!db[table]) db[table] = [];
    db[table].push(record);
    return record;
  };
  runtime.patch = async (table, id, patchData) => {
    const idx = (db[table] || []).findIndex((row) =>
      Object.values(row || {}).some((v) => String(v) === String(id)),
    );
    if (idx >= 0) {
      db[table][idx] = { ...db[table][idx], ...patchData };
      return db[table][idx];
    }
    return patchData;
  };
  runtime.create = async (table, record) => {
    if (!db[table]) db[table] = [];
    db[table].push(record);
    return record;
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => Object.assign(runtime, backup));
}

test("Auditoria: formatAuditDateTimeBR converte UTC para horário completo de Brasília/Bahia (DD/MM/AAAA às HH:mm:ss)", () => {
  const formatted = formatAuditDateTimeBR("2026-12-29T01:05:38.450Z");
  assert.equal(formatted.date, "28/12/2026");
  assert.equal(formatted.time, "22:05:38");
  assert.equal(formatted.full, "28/12/2026 às 22:05:38");

  const dateOnly = formatAuditDateTimeBR("2026-12-28");
  assert.equal(dateOnly.date, "28/12/2026");
  assert.equal(dateOnly.time, "—");

  const empty = formatAuditDateTimeBR("");
  assert.equal(empty.full, "—");
});

test("Auditoria: filtro por data em listarHistoricoAlteracoes usa data local da Bahia e ordena por instante", async () => {
  const db = {
    Auditoria: [
      {
        AuditoriaID: "aud-late-night",
        Quando: "2026-12-29T01:15:00.000Z", // 28/12/2026 22:15:00 BRT
        DataHora: "2026-12-29T01:15:00.000Z",
        Acao: "Registrar ponto",
        Modulo: "Ponto",
        QuemNome: "Maria",
        EmailUtilizador: "maria@house190.com",
      },
      {
        AuditoriaID: "aud-morning",
        Quando: "2026-12-28T13:00:00.000Z", // 28/12/2026 10:00:00 BRT
        DataHora: "2026-12-28T13:00:00.000Z",
        Acao: "Aprovar folga",
        Modulo: "Folgas",
        QuemNome: "Gleuce",
        EmailUtilizador: "gleuce@house190.com",
      },
      {
        AuditoriaID: "aud-next-day",
        Quando: "2026-12-29T12:00:00.000Z", // 29/12/2026 09:00:00 BRT
        DataHora: "2026-12-29T12:00:00.000Z",
        Acao: "Atualizar funcionário",
        Modulo: "Funcionarios",
        QuemNome: "Gleuce",
        EmailUtilizador: "gleuce@house190.com",
      },
    ],
  };
  const adminProfile = {
    UsuarioID: "u-admin",
    Nome: "Gleuce",
    Email: "gleuce@house190.com",
    Perfil: "Administrador",
    LojaID: "",
    Ativo: true,
  };

  await withMockRuntime(db, adminProfile, async () => {
    const portal = createPortalHandlers();
    const res = await portal.listarHistoricoAlteracoes([
      { startDate: "2026-12-28", endDate: "2026-12-28" },
    ]);
    assert.equal(res.success, true);
    assert.deepEqual(
      res.data.logs.map((l) => l.AuditoriaID),
      ["aud-late-night", "aud-morning"],
    );
  });
});

test("Férias CLT: solicita para ativo, bloqueia inativo, aprova e gera trilha na Auditoria", async () => {
  const db = {
    Funcionarios: [
      { FuncionarioID: "emp-ativo", Nome: "Ana Ativa", LojaID: "loja-1", Ativo: true },
      { FuncionarioID: "emp-inativo", Nome: "Joao Inativo", LojaID: "loja-1", Ativo: false },
    ],
    Ferias: [],
    Auditoria: [],
  };
  const adminProfile = {
    UsuarioID: "u-admin",
    FuncionarioID: "emp-admin",
    Nome: "Gleuce",
    Email: "gleuce@house190.com",
    Perfil: "Administrador",
    LojaID: "loja-1",
    Ativo: true,
  };

  await withMockRuntime(db, adminProfile, async () => {
    const advanced = createAdvancedHandlers();

    await assert.rejects(
      () =>
        advanced.solicitarFerias([
          {
            FuncionarioID: "emp-inativo",
            DataInicio: "2027-01-10",
            DataFim: "2027-01-19",
          },
        ]),
      /inativo/i,
    );

    const created = await advanced.solicitarFerias([
      {
        FuncionarioID: "emp-ativo",
        DataInicio: "2027-01-10",
        DataFim: "2027-01-24",
        Parcela: 1,
        TotalParcelas: 2,
        AbonoPecuniario: 0,
        Observacoes: "Primeira parcela",
      },
    ]);
    assert.equal(created.success, true);
    assert.equal(created.data.Dias, 15);
    assert.equal(created.data.Status, "Pendente");
    assert.equal(db.Auditoria.length, 1);
    assert.equal(db.Auditoria[0].Acao, "Solicitar férias");

    const approved = await advanced.decidirFerias([
      created.data.FeriasID,
      "aprovar",
      "Aprovado pela gestão",
    ]);
    assert.equal(approved.success, true);
    assert.equal(approved.data.Status, "Aprovada");
    assert.equal(db.Auditoria.length, 2);
    assert.equal(db.Auditoria[1].Acao, "Aprovar férias");
  });
});

test("Colaboradores inativos: helper isPortalEmployeeActive e getIncompletePunchesWithSession excluem inativos", async () => {
  assert.equal(isPortalEmployeeActive({ FuncionarioID: "1", Ativo: true }), true);
  assert.equal(isPortalEmployeeActive({ FuncionarioID: "2" }), true);
  assert.equal(isPortalEmployeeActive({ FuncionarioID: "3", Ativo: false }), false);
  assert.equal(isPortalEmployeeActive({ FuncionarioID: "4", Ativo: "false" }), false);
  assert.equal(isPortalEmployeeActive({ FuncionarioID: "5", Status: "Inativo" }), false);

  const db = {
    Funcionarios: [
      { FuncionarioID: "emp-ativo", Nome: "Ana Ativa", LojaID: "loja-1", Ativo: true },
      { FuncionarioID: "emp-inativo", Nome: "Carlos Inativo", LojaID: "loja-1", Ativo: false },
    ],
    RegistrosPonto: [
      {
        RegistroPontoID: "p-ativo",
        FuncionarioID: "emp-ativo",
        NomeFuncionario: "Ana Ativa",
        LojaID: "loja-1",
        Data: "2026-12-20",
        TipoMarcacao: "ENTRADA",
        DataHora: "2026-12-20T17:00:00-03:00",
        Status: "Válido",
      },
      {
        RegistroPontoID: "p-inativo",
        FuncionarioID: "emp-inativo",
        NomeFuncionario: "Carlos Inativo",
        LojaID: "loja-1",
        Data: "2026-12-20",
        TipoMarcacao: "ENTRADA",
        DataHora: "2026-12-20T17:00:00-03:00",
        Status: "Válido",
      },
    ],
    JornadasPonto: [],
  };
  const adminProfile = {
    UsuarioID: "u-admin",
    Nome: "Gleuce",
    Email: "gleuce@house190.com",
    Perfil: "Administrador",
    LojaID: "",
    Ativo: true,
  };

  await withMockRuntime(db, adminProfile, async () => {
    const clock = createClockHandlers();
    const res = await clock.getIncompletePunchesWithSession([{ month: "2026-12" }]);
    assert.equal(res.success, true);
    assert.deepEqual(
      res.data.incompletos.map((item) => item.FuncionarioID),
      ["emp-ativo"],
    );
  });
});

test("UI e Navegação: Férias reativada, Auditoria exibe Data e horário completo e inativos ocultos por padrão", async () => {
  const [indexHtml, scriptsHtml, portalJs, docsJs, journeyJs] = await Promise.all([
    readFile(new URL("../src/legacy/Index.html", import.meta.url), "utf8"),
    readFile(new URL("../src/legacy/Scripts.html", import.meta.url), "utf8"),
    readFile(new URL("../src/portal-gestao.js", import.meta.url), "utf8"),
    readFile(new URL("../src/documents.js", import.meta.url), "utf8"),
    readFile(new URL("../src/journey.js", import.meta.url), "utf8"),
  ]);

  // 1. Férias na sidebar, view dedicada, hub Ponto & Escala, Central de Demandas e Dashboard do colaborador
  assert.match(indexHtml, /data-view="vacations"[\s\S]*?<b>Férias<\/b>/);
  assert.match(indexHtml, /<section id="view-vacations"/);
  assert.match(indexHtml, /data-pending-filter="vacations"/);
  assert.match(indexHtml, /id="vacationPendingCards"/);
  assert.match(portalJs, /\{\s*view:\s*"vacations",\s*label:\s*"Férias"/);
  assert.match(portalJs, /data-view-target="vacations"[^>]*>Férias<\/button>/);
  assert.match(journeyJs, /data-view-target="vacations">Pedir férias<\/button>/);

  // 2. Auditoria exibe Data e horário completo e não sobrescreve com dateBR
  assert.match(indexHtml, /<th>Data e horário<\/th>/);
  assert.match(scriptsHtml, /window\.loadPortalAuditHistory/);
  assert.match(scriptsHtml, /dateTimeBRParts_/);
  assert.match(portalJs, /formatAuditDateTimeBR\(l\.Quando \|\| l\.DataHora/);

  // 3. Colaboradores inativos ocultos por padrão em Funcionários, Banco de Horas, Ponto, Documentos e seletores
  assert.match(indexHtml, /id="toggleInactiveEmployeesBtn"/);
  assert.match(scriptsHtml, /showInactiveEmployees:\s*false/);
  assert.match(scriptsHtml, /all = arr\(data\.employees\)\.filter\(\(item\) => isEmployeeActive_\(item\)\)/);
  assert.match(scriptsHtml, /function isEmployeeActive_\(emp\)/);
  assert.match(docsJs, /const isActiveEmployee = \(e\) =>/);
});
