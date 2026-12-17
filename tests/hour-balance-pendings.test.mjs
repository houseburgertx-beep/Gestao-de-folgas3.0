import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  accumulatedHourBalance,
  describePendingDay,
} from "../src/core/api-clock.js";

const employee = {
  FuncionarioID: "EMP-1",
  Nome: "Maria Teste",
  LojaID: "LOJA-1",
  NomeLoja: "House Burger",
  Ativo: true,
  DiaFolgaPreferencial: "Segunda-feira",
  SegundoDiaFolgaPreferencial: "Terça-feira",
};

const scheduleWithBreak = {
  JornadaID: "J-1",
  FuncionarioID: "EMP-1",
  Ativa: true,
  HoraEntrada: "17:00",
  HoraSaida: "23:30",
  CargaDiariaMinutos: 330,
  DuracaoIntervaloMinutos: 60,
  ToleranciaMinutos: 10,
  DiasTrabalho: "Quarta,Quinta,Sexta,Sábado,Domingo",
};

const scheduleNoBreak = {
  ...scheduleWithBreak,
  JornadaID: "J-2",
  DuracaoIntervaloMinutos: 0,
  CargaDiariaMinutos: 360,
  HoraSaida: "23:00",
};

test("accumulatedHourBalance detalha pendencia de saida final esquecida e limpa apos correcao", () => {
  const baseRecords = [
    {
      RegistroPontoID: "P-1",
      FuncionarioID: "EMP-1",
      Data: "2026-12-10",
      TipoMarcacao: "ENTRADA",
      DataHora: "2026-12-10T17:00:00-03:00",
      Status: "Válido",
    },
  ];

  const pendingResult = accumulatedHourBalance({
    employees: [employee],
    records: baseRecords,
    schedules: [scheduleNoBreak],
    timeOff: [],
    justifications: [],
    movements: [],
    throughMonth: "2026-12",
    currentDate: "2026-12-14",
  });

  const emp = pendingResult.employees[0];
  assert.equal(emp.pendencias, 1);
  assert.equal(emp.pendenciasDetalhes.length, 1);
  const detail = emp.pendenciasDetalhes[0];
  assert.equal(detail.data, "2026-12-10");
  assert.equal(detail.dataBR, "10/12/2026");
  assert.equal(detail.tipo, "sem_saida");
  assert.equal(detail.podeConcluirSaida, true);
  assert.equal(detail.horarioSugeridoSaida, "23:00");
  assert.match(detail.batidasResumo, /Entrada 17:00/);

  const fixedResult = accumulatedHourBalance({
    employees: [employee],
    records: [
      ...baseRecords,
      {
        RegistroPontoID: "P-2",
        FuncionarioID: "EMP-1",
        Data: "2026-12-10",
        TipoMarcacao: "SAIDA_FINAL",
        DataHora: "2026-12-10T23:00:00-03:00",
        Status: "Válido",
      },
    ],
    schedules: [scheduleNoBreak],
    timeOff: [],
    justifications: [],
    movements: [],
    throughMonth: "2026-12",
    currentDate: "2026-12-14",
  });

  assert.equal(fixedResult.employees[0].pendencias, 0);
  assert.deepEqual(fixedResult.employees[0].pendenciasDetalhes, []);
});

test("accumulatedHourBalance classifica pendencias de intervalo, retorno, >12h, entrada duplicada e dia em aberto", () => {
  const records = [
    // 2026-12-09 (Quarta): entrada + saida sem intervalo (exige intervalo)
    {
      RegistroPontoID: "R-1",
      FuncionarioID: "EMP-1",
      Data: "2026-12-09",
      TipoMarcacao: "ENTRADA",
      DataHora: "2026-12-09T17:00:00-03:00",
      Status: "Válido",
    },
    {
      RegistroPontoID: "R-2",
      FuncionarioID: "EMP-1",
      Data: "2026-12-09",
      TipoMarcacao: "SAIDA_FINAL",
      DataHora: "2026-12-09T23:30:00-03:00",
      Status: "Válido",
    },
    // 2026-12-10 (Quinta): entrada + saida intervalo + saida final (faltou retorno)
    {
      RegistroPontoID: "R-3",
      FuncionarioID: "EMP-1",
      Data: "2026-12-10",
      TipoMarcacao: "ENTRADA",
      DataHora: "2026-12-10T17:00:00-03:00",
      Status: "Válido",
    },
    {
      RegistroPontoID: "R-4",
      FuncionarioID: "EMP-1",
      Data: "2026-12-10",
      TipoMarcacao: "SAIDA_INTERVALO",
      DataHora: "2026-12-10T20:00:00-03:00",
      Status: "Válido",
    },
    {
      RegistroPontoID: "R-5",
      FuncionarioID: "EMP-1",
      Data: "2026-12-10",
      TipoMarcacao: "SAIDA_FINAL",
      DataHora: "2026-12-10T23:30:00-03:00",
      Status: "Válido",
    },
    // 2026-12-11 (Sexta): turno acima de 12h
    {
      RegistroPontoID: "R-6",
      FuncionarioID: "EMP-1",
      Data: "2026-12-11",
      TipoMarcacao: "ENTRADA",
      DataHora: "2026-12-11T08:00:00-03:00",
      Status: "Válido",
    },
    {
      RegistroPontoID: "R-7",
      FuncionarioID: "EMP-1",
      Data: "2026-12-11",
      TipoMarcacao: "SEM_DESCANSO",
      DataHora: "2026-12-11T12:00:00-03:00",
      Status: "Válido",
    },
    {
      RegistroPontoID: "R-8",
      FuncionarioID: "EMP-1",
      Data: "2026-12-11",
      TipoMarcacao: "SAIDA_FINAL",
      DataHora: "2026-12-11T21:30:00-03:00",
      Status: "Válido",
    },
    // 2026-12-12 (Sabado): entrada duplicada
    {
      RegistroPontoID: "R-9",
      FuncionarioID: "EMP-1",
      Data: "2026-12-12",
      TipoMarcacao: "ENTRADA",
      DataHora: "2026-12-12T17:00:00-03:00",
      Status: "Válido",
    },
    {
      RegistroPontoID: "R-10",
      FuncionarioID: "EMP-1",
      Data: "2026-12-12",
      TipoMarcacao: "ENTRADA",
      DataHora: "2026-12-12T17:05:00-03:00",
      Status: "Válido",
    },
    // 2026-12-13 (Domingo - dia atual): turno ainda aberto
    {
      RegistroPontoID: "R-11",
      FuncionarioID: "EMP-1",
      Data: "2026-12-13",
      TipoMarcacao: "ENTRADA",
      DataHora: "2026-12-13T17:00:00-03:00",
      Status: "Válido",
    },
  ];

  const result = accumulatedHourBalance({
    employees: [employee],
    records,
    schedules: [scheduleWithBreak],
    timeOff: [],
    justifications: [],
    movements: [],
    throughMonth: "2026-12",
    currentDate: "2026-12-13",
  });

  const details = result.employees[0].pendenciasDetalhes;
  assert.equal(result.employees[0].pendencias, 5);
  assert.equal(details.length, 5);

  const byDate = Object.fromEntries(details.map((d) => [d.data, d]));

  // 2026-12-09: sem intervalo
  assert.equal(byDate["2026-12-09"].tipo, "sem_intervalo");
  assert.equal(byDate["2026-12-09"].podeMarcarSemDescanso, true);
  assert.equal(byDate["2026-12-09"].podeConcluirSaida, false);
  const midMs = new Date(byDate["2026-12-09"].horarioSugeridoSemDescanso).getTime();
  assert.ok(midMs > new Date("2026-12-09T17:00:00-03:00").getTime());
  assert.ok(midMs < new Date("2026-12-09T23:30:00-03:00").getTime());

  // 2026-12-10: sem retorno de intervalo
  assert.equal(byDate["2026-12-10"].tipo, "sem_retorno_intervalo");
  assert.equal(byDate["2026-12-10"].podeInserirRetorno, true);
  assert.equal(byDate["2026-12-10"].horarioSugeridoRetorno, "21:00");

  // 2026-12-11: revisao 12h
  assert.equal(byDate["2026-12-11"].tipo, "revisao_12h");
  assert.equal(byDate["2026-12-11"].revisaoObrigatoria, true);
  assert.equal(byDate["2026-12-11"].podeConcluirSaida, false);

  // 2026-12-12: entrada duplicada
  assert.equal(byDate["2026-12-12"].tipo, "entrada_duplicada");
  assert.equal(byDate["2026-12-12"].podeConcluirSaida, false);

  // 2026-12-13: dia atual em aberto
  assert.equal(byDate["2026-12-13"].tipo, "dia_atual_em_aberto");
  assert.equal(byDate["2026-12-13"].diaAtual, true);
  assert.equal(byDate["2026-12-13"].podeConcluirSaida, false);
});

test("describePendingDay cobre falta de entrada e entrada sem intervalo nem saida", () => {
  const noEntry = describePendingDay(
    "2026-12-10",
    {
      entrada: "",
      saidaIntervalo: "",
      retornoIntervalo: "",
      saida: "23:00",
      hasPunches: true,
      openShift: false,
      unmatchedEntry: false,
      requiresMiddlePunches: false,
      middlePunchesComplete: true,
      reviewRequired: false,
      semDescanso: false,
    },
    [
      {
        RegistroPontoID: "X-1",
        TipoMarcacao: "SAIDA_FINAL",
        DataHora: "2026-12-10T23:00:00-03:00",
        Status: "Válido",
      },
    ],
    scheduleWithBreak,
    "2026-12-12",
  );
  assert.equal(noEntry.tipo, "sem_entrada");
  assert.equal(noEntry.podeInserirEntrada, true);
  assert.equal(noEntry.horarioSugeridoEntrada, "17:00");

  const entryOnlyNeedsBreak = describePendingDay(
    "2026-12-10",
    {
      entrada: "17:00",
      saidaIntervalo: "",
      retornoIntervalo: "",
      saida: "",
      hasPunches: true,
      openShift: true,
      unmatchedEntry: false,
      requiresMiddlePunches: true,
      middlePunchesComplete: false,
      reviewRequired: false,
      semDescanso: false,
    },
    [
      {
        RegistroPontoID: "X-2",
        TipoMarcacao: "ENTRADA",
        DataHora: "2026-12-10T17:00:00-03:00",
        Status: "Válido",
      },
    ],
    scheduleWithBreak,
    "2026-12-12",
  );
  assert.equal(entryOnlyNeedsBreak.tipo, "sem_saida_e_intervalo");
  assert.equal(entryOnlyNeedsBreak.podeConcluirSaida, true);
  assert.equal(entryOnlyNeedsBreak.podeMarcarSemDescanso, true);
  assert.equal(entryOnlyNeedsBreak.horarioSugeridoSaida, "23:30");
});

test("UI de Banco de Horas torna o campo de pendencias clicavel com modal e acoes de correcao", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const scripts = fs.readFileSync(path.join(root, "src/legacy/Scripts.html"), "utf8");
  const dialogs = fs.readFileSync(path.join(root, "src/legacy/Dialogs.html"), "utf8");
  const indexHtml = fs.readFileSync(path.join(root, "src/legacy/Index.html"), "utf8");

  assert.match(dialogs, /<dialog id="hourBalancePendingsDialog"/);
  assert.match(dialogs, /id="hourBalancePendingsList"/);
  assert.match(indexHtml, /id="adminHourBalancePendingCard"/);

  assert.match(scripts, /data-action="inspect-hour-balance-pendings"/);
  assert.match(scripts, /function openHourBalancePendings_\(/);
  assert.match(scripts, /data-action="pending-quick-fix-exit"/);
  assert.match(scripts, /data-action="pending-register-punch"/);
  assert.match(scripts, /data-action="pending-mark-no-break"/);
  assert.match(scripts, /data-action="pending-justify-day"/);
  assert.match(scripts, /data-action="pending-open-clock"/);
});
