import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  AUTO_MONTHLY_LEAVE_CREDIT_ENABLED,
  timeOffBalanceUnits,
} from "../src/core/api-base.js";
import { isScheduledWorkday } from "../src/core/api-clock.js";
import { workday } from "../src/core/reminder-policy.js";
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
  assert.match(pwaJs, /SERVICE_WORKER_VERSION = "6\.18\.0"/);
  assert.match(swJs, /CACHE_NAME = "house-folgas-v6\.18\.0"/);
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
