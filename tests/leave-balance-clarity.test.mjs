import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {
  buildEmployeeLeaveBalanceDetails,
  createBaseHandlers,
  isMonthlyLeaveEmployeeEligible,
} from "../src/core/api-base.js";
import { runtime } from "../src/core/runtime.js";

test("novo usuário criado ou admitido no mês atual não recebe folga extra mensal antes da virada do mês", () => {
  // Criado no mês atual (2026-11) -> bloqueado em 2026-11, elegível na virada para 2026-12
  const createdThisMonth = {
    FuncionarioID: "emp-new-1",
    Ativo: true,
    DataCriacao: "2026-11-30T23:00:00.000Z",
    DataAdmissao: "2026-11-30",
  };
  assert.equal(isMonthlyLeaveEmployeeEligible(createdThisMonth, "2026-11"), false);
  assert.equal(isMonthlyLeaveEmployeeEligible(createdThisMonth, "2026-12"), true);

  // Criado no mês atual mesmo com admissão anterior (cadastro retroativo com saldo inicial manual)
  const backfilledToday = {
    FuncionarioID: "emp-new-2",
    Ativo: true,
    DataCriacao: "2026-11-18T14:00:00.000Z",
    DataAdmissao: "2025-04-10",
  };
  assert.equal(isMonthlyLeaveEmployeeEligible(backfilledToday, "2026-11"), false);
  assert.equal(isMonthlyLeaveEmployeeEligible(backfilledToday, "2026-12"), true);

  // Admissão futura -> bloqueado até passar do mês da admissão
  const futureHire = {
    FuncionarioID: "emp-new-3",
    Ativo: true,
    DataCriacao: "2026-10-28T10:00:00.000Z",
    DataAdmissao: "2026-12-01",
  };
  assert.equal(isMonthlyLeaveEmployeeEligible(futureHire, "2026-11"), false);
  assert.equal(isMonthlyLeaveEmployeeEligible(futureHire, "2026-12"), false);
  assert.equal(isMonthlyLeaveEmployeeEligible(futureHire, "2027-01"), true);

  // Funcionário antigo (criado e admitido antes do mês atual) -> elegível normalmente
  const veteran = {
    FuncionarioID: "emp-vet-1",
    Ativo: true,
    DataCriacao: "2026-08-05T10:00:00.000Z",
    DataAdmissao: "2026-08-01",
  };
  assert.equal(isMonthlyLeaveEmployeeEligible(veteran, "2026-11"), true);

  // Inativo nunca é elegível
  assert.equal(isMonthlyLeaveEmployeeEligible({ ...veteran, Ativo: false }, "2026-11"), false);
});

test("buildEmployeeLeaveBalanceDetails explica cada folga extra disponível por origem com FIFO e saldo legado", () => {
  const employee = {
    FuncionarioID: "emp-10",
    Nome: "Carla Souza",
    NomeLoja: "House Burger Teixeira",
    SaldoFolgas: 4,
    DataCriacao: "2026-05-01T10:00:00.000Z",
    SaldoFolgasLancamentos: {
      "credito-mensal-emp-10-2026-09": {
        Delta: 1,
        Tipo: "Crédito mensal da quinta folga",
        Competencia: "2026-09",
        DataAtualizacao: "2026-09-01T08:00:00.000Z",
      },
      "credito-feriado-fer1-emp-10": {
        Delta: 1,
        Tipo: "Crédito por feriado",
        NomeFeriado: "Proclamação da República",
        DataFeriado: "2026-11-15",
        DataAtualizacao: "2026-11-15T09:00:00.000Z",
      },
      "ajuste-manual-abc": {
        Delta: 2,
        Tipo: "Ajuste manual da gestão",
        Motivo: "Cobertura de turno extra domingo",
        CriadoPor: "gerente@house190.com",
        DataAtualizacao: "2026-11-20T12:00:00.000Z",
      },
    },
  };
  const movements = [
    {
      MovimentoID: "folga-f1",
      FuncionarioID: "emp-10",
      Tipo: "Folga aprovada",
      ReferenciaID: "f1",
      Delta: -1,
      DataMovimento: "2026-10-10T10:00:00.000Z",
    },
  ];
  const timeOff = [
    {
      FolgaID: "f1",
      FuncionarioID: "emp-10",
      DataInicio: "2026-10-12",
      DataFim: "2026-10-12",
      TipoFolga: "Folga extra",
      Motivo: "Descanso pessoal",
    },
  ];

  const details = buildEmployeeLeaveBalanceDetails({ employee, movements, timeOff });
  assert.equal(details.currentBalance, 4);
  assert.equal(details.totalCredited, 4);
  assert.equal(details.totalUsed, 1);

  // FIFO: o débito de -1 consumiu Set/2026 (+1), restando 3 rastreadas (+2 ajuste +1 feriado) + 1 saldo anterior ao extrato = 4!
  const sumActive = details.activeLeaves.reduce((s, x) => s + x.units, 0);
  assert.equal(sumActive, 4);
  assert.ok(details.activeLeaves.some((x) => /Proclamação da República/.test(x.title)));
  assert.ok(details.activeLeaves.some((x) => /Cobertura de turno extra domingo/.test(x.detail)));
  assert.ok(details.activeLeaves.some((x) => x.category === "legacy" && x.units === 1));
  assert.ok(details.history.some((x) => /12\/10\/2026/.test(x.title) && x.delta === -1));
});

test("createEmployee e updateEmployee registram origem e motivo no extrato de saldo de folgas", async () => {
  const names = ["requireProfile", "getById", "upsert", "list", "audit"];
  const original = Object.fromEntries(names.map((n) => [n, runtime[n]]));
  const savedEmployees = new Map();
  const savedMovements = [];
  runtime.requireProfile = async () => ({
    UsuarioID: "adm-1",
    Perfil: "Administrador",
    Email: "admin@house190.com",
    LojaID: "loja-1",
    Ativo: true,
  });
  runtime.getById = async (table, id) => {
    if (table === "Lojas") return { LojaID: "loja-1", NomeLoja: "House Burger" };
    if (table === "Funcionarios") return savedEmployees.get(id) || null;
    return null;
  };
  runtime.upsert = async (table, row) => {
    if (table === "Funcionarios") savedEmployees.set(row.FuncionarioID, row);
    if (table === "MovimentosSaldoFolgas") savedMovements.push(row);
    return row;
  };
  runtime.list = async (table) => (table === "MovimentosSaldoFolgas" ? savedMovements : []);
  runtime.audit = async () => {};
  try {
    const handlers = createBaseHandlers();
    const created = await handlers.createEmployee([
      {
        Nome: "João Novo",
        Email: "joao@house190.com",
        LojaID: "loja-1",
        SaldoFolgas: 0,
      },
    ]);
    assert.equal(created.data.SaldoFolgas, 0);
    assert.equal(savedMovements.length, 0);
    // Novo funcionário criado hoje não pode ser elegível para crédito mensal neste mesmo mês
    assert.equal(
      isMonthlyLeaveEmployeeEligible(created.data, created.data.DataCriacao.slice(0, 7)),
      false,
    );

    const updated = await handlers.updateEmployee([
      created.data.FuncionarioID,
      {
        SaldoFolgas: 2,
        MotivoSaldoFolgas: "Trabalhou em dois feriados municipais",
      },
    ]);
    assert.equal(updated.data.SaldoFolgas, 2);
    assert.equal(savedMovements.length, 1);
    assert.equal(savedMovements[0].Delta, 2);
    assert.equal(savedMovements[0].Motivo, "Trabalhou em dois feriados municipais");

    const detailsRes = await handlers.getEmployeeLeaveBalanceDetails([
      { funcionarioId: created.data.FuncionarioID },
    ]);
    assert.equal(detailsRes.data.currentBalance, 2);
    assert.equal(detailsRes.data.activeLeaves.length, 1);
    assert.equal(detailsRes.data.activeLeaves[0].detail, "Trabalhou em dois feriados municipais");
  } finally {
    Object.assign(runtime, original);
  }
});

test("interface expõe olhinho minimalista na Home, Folgas, Solicitação, Funcionários e Edição sem emojis", async () => {
  const [journey, indexHtml, dialogs, scripts] = await Promise.all([
    readFile(new URL("../src/journey.js", import.meta.url), "utf8"),
    readFile(new URL("../src/legacy/Index.html", import.meta.url), "utf8"),
    readFile(new URL("../src/legacy/Dialogs.html", import.meta.url), "utf8"),
    readFile(new URL("../src/legacy/Scripts.html", import.meta.url), "utf8"),
  ]);
  assert.match(journey, /data-j-leave-balance-info/);
  assert.equal((indexHtml.match(/id="timeOffBalancesStrip"/g) || []).length, 1);
  assert.match(dialogs, /id="leaveBalanceDetailsDialog"/);
  assert.match(dialogs, /id="timeOffRequesterBalanceEye"/);
  assert.match(dialogs, /id="employeeBalanceReason"/);
  assert.match(dialogs, /id="employeeBalanceEyeBtn"/);
  assert.match(scripts, /data-action="view-leave-balance"/);
  assert.match(scripts, /renderTimeOffBalancesStrip_/);
  assert.match(scripts, /openLeaveBalanceDetailsDialog/);

  const modalChunk = dialogs.slice(
    dialogs.indexOf('id="leaveBalanceDetailsDialog"'),
    dialogs.indexOf("</dialog>", dialogs.indexOf('id="leaveBalanceDetailsDialog"')),
  );
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(modalChunk), false, "modal de extrato de folgas não deve conter emojis");
});
