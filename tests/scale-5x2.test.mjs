import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  AUTO_MONTHLY_LEAVE_CREDIT_ENABLED,
  buildFixedOffHistory,
  timeOffBalanceUnits,
} from "../src/core/api-base.js";
import {
  accumulatedHourBalance,
  isClosedMirrorMonth,
  isEligibleMirrorEmployee,
  isScheduledWorkday,
} from "../src/core/api-clock.js";
import { fixedOffDaysForDate, workday } from "../src/core/reminder-policy.js";
import { formatDocTagLabel, getDocCategory } from "../src/documents.js";
import { hrAdapter } from "../src/hr-adapter.js";
import { parseCopilotIntent } from "../src/copilot.js";

test("Escala 5x2: crédito automático mensal está desativado", () => {
  assert.equal(AUTO_MONTHLY_LEAVE_CREDIT_ENABLED, false);
});

test("Escala 5x2: substituição provisória de folga fixa não desconta saldo de folgas extras", () => {
  const provisionalMove = timeOffBalanceUnits({
    TipoFolga: "Folga manual",
    Periodo: "Dia inteiro",
    DataInicio: "2026-12-17",
    DataFim: "2026-12-17",
    FolgaFixaSubstituidaData: "2026-12-14",
  });
  assert.equal(provisionalMove, 0);

  const regularExtraLeave = timeOffBalanceUnits({
    TipoFolga: "Folga manual",
    Periodo: "Dia inteiro",
    DataInicio: "2026-12-17",
    DataFim: "2026-12-17",
  });
  assert.equal(regularExtraLeave, 1);
});

test("Escala 5x2: motor de ponto respeita 2 folgas fixas semanais e troca provisória", () => {
  const schedule = { DiasTrabalho: "0,3,4,5,6", Ativa: true };
  const employee = {
    FuncionarioID: "emp-5x2",
    DiaFolgaPreferencial: "Segunda-feira",
    SegundoDiaFolgaPreferencial: "Terça-feira",
  };

  // Sem troca provisória: segunda (1) e terça (2) são folgas; demais dias são trabalho
  assert.equal(isScheduledWorkday(schedule, employee, 1), false);
  assert.equal(isScheduledWorkday(schedule, employee, 2), false);
  assert.equal(isScheduledWorkday(schedule, employee, 0), true);
  assert.equal(isScheduledWorkday(schedule, employee, 3), true);
  assert.equal(isScheduledWorkday(schedule, employee, 4), true);
  assert.equal(isScheduledWorkday(schedule, employee, 5), true);
  assert.equal(isScheduledWorkday(schedule, employee, 6), true);

  // Com troca provisória: segunda 2026-12-14 vira dia normal de trabalho (espera carga individual)
  const provisionalLeave = [
    {
      FuncionarioID: "emp-5x2",
      Status: "Aprovada",
      DataInicio: "2026-12-17",
      DataFim: "2026-12-17",
      FolgaFixaSubstituidaData: "2026-12-14",
    },
  ];
  assert.equal(
    isScheduledWorkday(schedule, employee, 1, "2026-12-14", provisionalLeave),
    true,
  );
  // Terça 2026-12-15 continua sendo a outra folga fixa
  assert.equal(
    isScheduledWorkday(schedule, employee, 2, "2026-12-15", provisionalLeave),
    false,
  );
});

test("Escala 5x2: reminder-policy respeita 2 folgas fixas, fallback 5x2 e troca provisória", () => {
  const employee = {
    FuncionarioID: "emp-5x2",
    DiaFolgaPreferencial: "Segunda-feira",
    SegundoDiaFolgaPreferencial: "Terça-feira",
  };
  const schedule = { DiasTrabalho: "0,3,4,5,6", Ativa: true };
  const provisionalTimeOff = [
    {
      FuncionarioID: "emp-5x2",
      Status: "Aprovada",
      DataInicio: "2026-12-17", // Quinta-feira
      DataFim: "2026-12-17",
      FolgaFixaSubstituidaData: "2026-12-14", // Segunda-feira vira trabalho
    },
  ];

  // Sem troca na semana seguinte: segunda 2026-12-21 e terça 2026-12-22 são folga
  assert.equal(workday(employee, schedule, "2026-12-21", provisionalTimeOff), false);
  assert.equal(workday(employee, schedule, "2026-12-22", provisionalTimeOff), false);
  assert.equal(workday(employee, schedule, "2026-12-23", provisionalTimeOff), true);

  // Na semana provisória: segunda 2026-12-14 é trabalho e quinta 2026-12-17 é folga
  assert.equal(workday(employee, schedule, "2026-12-14", provisionalTimeOff), true);
  assert.equal(workday(employee, schedule, "2026-12-15", provisionalTimeOff), false);
  assert.equal(workday(employee, schedule, "2026-12-17", provisionalTimeOff), false);

  // Fallback sem folga fixa nem DiasTrabalho usa 5x2 (seg-sex)
  assert.equal(workday({ FuncionarioID: "emp-fallback" }, {}, "2026-12-19", []), false); // Sábado
  assert.equal(workday({ FuncionarioID: "emp-fallback" }, {}, "2026-12-20", []), false); // Domingo
  assert.equal(workday({ FuncionarioID: "emp-fallback" }, {}, "2026-12-18", []), true); // Sexta
});

test("Escala 5x2: UI e Scripts preservam 2ª folga fixa, versão 6.18.0 e atalhos provisórios visíveis", async () => {
  const [dialogsHtml, scriptsHtml, indexHtml, pwaJs, swJs] = await Promise.all([
    readFile(new URL("../src/legacy/Dialogs.html", import.meta.url), "utf8"),
    readFile(new URL("../src/legacy/Scripts.html", import.meta.url), "utf8"),
    readFile(new URL("../src/legacy/Index.html", import.meta.url), "utf8"),
    readFile(new URL("../src/pwa.js", import.meta.url), "utf8"),
    readFile(new URL("../public/sw.js", import.meta.url), "utf8"),
  ]);

  assert.match(dialogsHtml, /id="employeeFixedDay1"/);
  assert.match(dialogsHtml, /id="employeeFixedDay2"/);
  assert.match(dialogsHtml, /id="timeOffReplaceFixedDate"/);
  assert.doesNotMatch(scriptsHtml, /SegundoDiaFolgaPreferencial:\s*""/);
  assert.match(scriptsHtml, /SegundoDiaFolgaPreferencial:\s*\$\("#employeeFixedDay2"\)\?\.value \|\| ""/);
  assert.match(scriptsHtml, /FolgaFixaSubstituidaData:/);
  assert.match(scriptsHtml, /syncEmployeeWorkDaysFromFixedOffs_/);
  assert.match(scriptsHtml, /openProvisionalFixedSwapDialog_/);
  assert.match(indexHtml, /id="timeOffProvisionalBtn"/);
  assert.match(indexHtml, /id="calendarProvisionalBtn"/);
  assert.match(indexHtml, /Folgas fixas \(5x2\)/);
  assert.match(pwaJs, /SERVICE_WORKER_VERSION = "6\.18\.3"/);
  assert.match(swJs, /CACHE_NAME = "house-folgas-v6\.18\.3"/);
});

test("Documentos: Espelho de Ponto e Recibo de Vale nunca são classificados como Holerite", () => {
  const espelho = {
    DocumentoID: "ESPELHO_2026-11_emp1",
    Tipo: "Espelho de Ponto",
    OrigemTipo: "ESPELHO_PONTO",
    Titulo: "Espelho de Ponto — Novembro de 2026",
    MesReferencia: "2026-11",
  };
  const vale = {
    DocumentoID: "vale-1",
    Tipo: "Recibo de Vale",
    Titulo: "Recibo de Vale (R$ 300,00) - 2026-12",
    MesReferencia: "2026-12",
  };
  const holerite = {
    DocumentoID: "hol-1",
    Tipo: "Holerite",
    Titulo: "Holerite — Setembro/2026",
    MesReferencia: "2026-09",
  };

  assert.equal(getDocCategory(espelho), "espelho");
  assert.equal(formatDocTagLabel(espelho), "Espelho de Ponto");
  assert.equal(getDocCategory(vale), "termo");
  assert.equal(formatDocTagLabel(vale), "Recibo de Vale");
  assert.equal(getDocCategory(holerite), "holerite");
  assert.equal(formatDocTagLabel(holerite), "Holerite");
});

test("Documentos e Espelhos: bloqueia geração para mês em aberto, PointerEvent e contas demo/teste", async () => {
  assert.equal(isClosedMirrorMonth("2026-11", "2026-12-15"), true);
  assert.equal(isClosedMirrorMonth("2026-12", "2026-12-15"), false);
  assert.equal(isClosedMirrorMonth("2027-01", "2026-12-15"), false);
  assert.equal(isClosedMirrorMonth("[object PointerEvent]", "2026-12-15"), false);

  assert.equal(isEligibleMirrorEmployee({ FuncionarioID: "", Nome: "Financeiro" }), false);
  assert.equal(isEligibleMirrorEmployee({ FuncionarioID: "func_gleuce_demo", Nome: "Gleuce" }), false);
  assert.equal(isEligibleMirrorEmployee({ FuncionarioID: "id-1", Nome: "teste", LojaID: "CENTRAL" }), false);
  assert.equal(isEligibleMirrorEmployee({ FuncionarioID: "id-2", Nome: "eu", LojaID: "CENTRAL" }), false);
  assert.equal(isEligibleMirrorEmployee({ FuncionarioID: "id-3", Nome: "Maria", LojaID: "loja_modelo_zerada" }), false);
  assert.equal(isEligibleMirrorEmployee({ FuncionarioID: "id-4", Nome: "Maria Eduarda", LojaID: "97595134-05f0-4b1f-b99f-a97c544b2866" }), true);

  const docsJs = await readFile(new URL("../src/documents.js", import.meta.url), "utf8");
  assert.match(docsJs, /doc\.ArquivoDriveFileID \|\|\s*\n\s*doc\.DriveFileID/);
  assert.match(docsJs, /if \(isEspelhoDoc && typeof window\.openTimeClockMirrorSign === "function"\)/);
});

test("Escala 5x2: adicionar 2ª folga fixa não retroage nem gera horas extras indevidas no passado", () => {
  const previousEmployee = {
    FuncionarioID: "emp-retro",
    Nome: "Maria Eduarda",
    Ativo: true,
    DataAdmissao: "2026-10-25",
    DiaFolgaPreferencial: "Segunda-feira",
    SegundoDiaFolgaPreferencial: "",
  };
  const history = buildFixedOffHistory(
    previousEmployee,
    "Segunda-feira",
    "Quinta-feira",
    "2026-12-14",
  );
  assert.equal(history.length, 2);
  assert.deepEqual(history[0], {
    vigenteDe: "2026-10-25",
    vigenteAte: "2026-12-13",
    dia1: "Segunda-feira",
    dia2: "",
  });
  assert.deepEqual(history[1], {
    vigenteDe: "2026-12-14",
    vigenteAte: "",
    dia1: "Segunda-feira",
    dia2: "Quinta-feira",
  });

  const updatedEmployee = {
    ...previousEmployee,
    DiaFolgaPreferencial: "Segunda-feira",
    SegundoDiaFolgaPreferencial: "Quinta-feira",
    HistoricoFolgasFixas: history,
  };

  // Na quinta-feira passada (2026-12-10), ainda vigorava apenas Segunda-feira
  assert.deepEqual(fixedOffDaysForDate(updatedEmployee, "2026-12-10"), ["Segunda-feira"]);
  // Na quinta-feira futura (2026-12-17), já vigoram Segunda e Quinta
  assert.deepEqual(fixedOffDaysForDate(updatedEmployee, "2026-12-17"), [
    "Segunda-feira",
    "Quinta-feira",
  ]);

  const schedule = {
    FuncionarioID: "emp-retro",
    Ativa: true,
    VigenteDe: "2026-10-25",
    VigenteAte: "",
    HoraEntrada: "08:00",
    HoraSaidaIntervalo: "12:00",
    HoraRetornoIntervalo: "13:00",
    HoraSaida: "17:00",
    DuracaoIntervaloMinutos: 60,
    CargaDiariaMinutos: 480,
    DiasTrabalho: "0,2,3,5,6",
    ToleranciaMinutos: 10,
  };

  // Quinta 2026-12-10 (passado) é dia normal de trabalho; quinta 2026-12-17 (5x2) é folga
  assert.equal(workday(updatedEmployee, schedule, "2026-12-10", []), true);
  assert.equal(workday(updatedEmployee, schedule, "2026-12-17", []), false);
  assert.equal(isScheduledWorkday(schedule, updatedEmployee, 4, "2026-12-10", []), true);
  assert.equal(isScheduledWorkday(schedule, updatedEmployee, 4, "2026-12-17", []), false);

  // Trabalhou 8h exatas na quinta 2026-12-10 -> saldo DEVE ser 0 min (NUNCA +480 min de hora extra!)
  const summary = accumulatedHourBalance({
    employees: [updatedEmployee],
    schedules: [schedule],
    records: [
      { FuncionarioID: "emp-retro", Data: "2026-12-10", TipoMarcacao: "ENTRADA", DataHora: "2026-12-10T08:00:00-03:00" },
      { FuncionarioID: "emp-retro", Data: "2026-12-10", TipoMarcacao: "SAIDA_INTERVALO", DataHora: "2026-12-10T12:00:00-03:00" },
      { FuncionarioID: "emp-retro", Data: "2026-12-10", TipoMarcacao: "RETORNO_INTERVALO", DataHora: "2026-12-10T13:00:00-03:00" },
      { FuncionarioID: "emp-retro", Data: "2026-12-10", TipoMarcacao: "SAIDA_FINAL", DataHora: "2026-12-10T17:00:00-03:00" },
    ],
    throughMonth: "2026-12",
    employeeId: "emp-retro",
    currentDate: "2026-12-10",
  });
  const empRow = summary.employees[0];
  assert.equal(empRow.trabalhadoMinutos, 480);
  assert.equal(empRow.previstoMinutos, 480);
  assert.equal(empRow.saldoMinutos, 0);
});

test("Escala 5x2: colaborador sem folga fixa anterior preserva diasTrabalho histórico sem horas extras falsas", () => {
  const employee = {
    FuncionarioID: "emp-sem-fixa",
    Nome: "Simone",
    Ativo: true,
    DiaFolgaPreferencial: "Segunda-feira",
    SegundoDiaFolgaPreferencial: "Quinta-feira",
    HistoricoFolgasFixas: [
      {
        vigenteDe: "2020-01-01",
        vigenteAte: "2026-12-13",
        dia1: "",
        dia2: "",
        diasTrabalho: "1,2,3,4,5,6",
      },
      {
        vigenteDe: "2026-12-14",
        vigenteAte: "",
        dia1: "Segunda-feira",
        dia2: "Quinta-feira",
      },
    ],
  };
  const schedule = {
    FuncionarioID: "emp-sem-fixa",
    Ativa: true,
    VigenteDe: "2026-10-25",
    DiasTrabalho: "0,2,3,5,6",
  };
  // Na quinta passada (2026-12-10) e segunda passada (2026-12-07), trabalhava normalmente
  assert.equal(isScheduledWorkday(schedule, employee, 4, "2026-12-10", []), true);
  assert.equal(isScheduledWorkday(schedule, employee, 1, "2026-12-07", []), true);
  assert.equal(workday(employee, schedule, "2026-12-10", []), true);
  // A partir de 2026-12-14, segunda e quinta são folgas fixas
  assert.equal(isScheduledWorkday(schedule, employee, 4, "2026-12-17", []), false);
  assert.equal(workday(employee, schedule, "2026-12-17", []), false);
});

test("Escala 5x2: HR Adapter e Copiloto expõem ambas as folgas fixas e política 5x2", () => {
  const profile = hrAdapter.getProfile(
    { userId: "emp-5x2", role: "employee", storeId: "loja-1" },
    {
      employees: [
        {
          FuncionarioID: "emp-5x2",
          Nome: "Carlos Silva",
          DiaFolgaPreferencial: "Segunda-feira",
          SegundoDiaFolgaPreferencial: "Terça-feira",
        },
      ],
    },
  );
  assert.equal(profile.folgaFixa, "Segunda-feira e Terça-feira");
  assert.deepEqual(profile.folgasFixas, ["Segunda-feira", "Terça-feira"]);

  const intent5x2 = parseCopilotIntent("como funciona a escala 5x2?");
  assert.equal(intent5x2.type, "query");
  assert.match(intent5x2.reply, /escala 5x2/i);
  assert.match(intent5x2.reply, /2 folgas fixas semanais/i);
});
