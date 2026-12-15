// Pure scheduling policy shared by the sender and tests. Bahia uses UTC−03.
const minute = 60000;
const dayMs = 86400000;
export const active = (value) =>
  value === true ||
  value === 1 ||
  ["true", "1", "sim", "yes"].includes(String(value || "").toLowerCase());
export const bahiaDay = (timestamp) =>
  new Date(timestamp - 3 * 3600000).toISOString().slice(0, 10);
export const shiftDate = (day, delta) =>
  new Date(Date.parse(`${day}T12:00:00Z`) + delta * dayMs)
    .toISOString()
    .slice(0, 10);
const clock = (value) => {
  const m = String(value || "").match(/(?:^|T|\s)(\d{1,2}):(\d{2})/);
  return m && +m[1] < 24 && +m[2] < 60
    ? `${m[1].padStart(2, "0")}:${m[2]}`
    : null;
};
const at = (day, time) =>
  clock(time) ? Date.parse(`${day}T${clock(time)}:00-03:00`) : NaN;
export const scheduleForDay = (schedules, id, day) =>
  schedules
    .filter(
      (s) =>
        String(s.FuncionarioID) === String(id) &&
        active(s.Ativa) &&
        (!s.VigenteDe || s.VigenteDe.slice(0, 10) <= day) &&
        (!s.VigenteAte || s.VigenteAte.slice(0, 10) >= day),
    )
    .sort((a, b) =>
      String(b.VigenteDe || "").localeCompare(String(a.VigenteDe || "")),
    )[0];
export function fixedOffEntryForDate(employee, day = "") {
  if (!employee) return null;
  const target = String(day || "").slice(0, 10);
  const history = Array.isArray(employee.HistoricoFolgasFixas)
    ? employee.HistoricoFolgasFixas.filter(Boolean)
    : [];
  if (history.length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(target)) {
    const matched = history
      .filter(
        (entry) =>
          (!entry.vigenteDe || String(entry.vigenteDe).slice(0, 10) <= target) &&
          (!entry.vigenteAte || String(entry.vigenteAte).slice(0, 10) >= target),
      )
      .sort((a, b) =>
        String(b.vigenteDe || "").localeCompare(String(a.vigenteDe || "")),
      )[0];
    if (matched) return matched;
    const earliest = [...history].sort((a, b) =>
      String(a.vigenteDe || "").localeCompare(String(b.vigenteDe || "")),
    )[0];
    if (earliest && (!earliest.vigenteDe || target < String(earliest.vigenteDe).slice(0, 10))) {
      return earliest;
    }
  }
  return null;
}

export function fixedOffDaysForDate(employee, day = "") {
  if (!employee) return [];
  const entry = fixedOffEntryForDate(employee, day);
  if (entry) {
    return [entry.dia1, entry.dia2]
      .map((d) => String(d || "").trim())
      .filter(Boolean);
  }
  return [
    employee.DiaFolgaPreferencial,
    employee.SegundoDiaFolgaPreferencial,
  ]
    .map((d) => String(d || "").trim())
    .filter(Boolean);
}

export function workday(employee, schedule, day, timeOff) {
  const offs = timeOff.filter(
    (o) =>
      String(o.FuncionarioID) === String(employee.FuncionarioID) &&
      ["Aprovada", "Concluída"].includes(o.Status),
  );
  // Partial-day leave is deliberately not guessed: suppress the scheduled reminder.
  if (
    offs.some(
      (o) =>
        (o.DataInicio || "").slice(0, 10) <= day &&
        (o.DataFim || o.DataInicio || "").slice(0, 10) >= day,
    )
  )
    return false;
  const fixedReplacedToday = offs.some(
    (o) => String(o.FolgaFixaSubstituidaData || "").slice(0, 10) === day,
  );
  if (fixedReplacedToday) return true;
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  const names = ["dom", "seg", "ter", "qua", "qui", "sex", "sab"];
  const historyEntry = fixedOffEntryForDate(employee, day);
  const fixed = fixedOffDaysForDate(employee, day)
    .map((s) =>
      names.indexOf(
        String(s)
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
          .slice(0, 3),
      ),
    )
    .filter((n) => n >= 0);
  if (fixed.length) return !fixed.includes(weekday);
  const workdaysRaw =
    historyEntry?.diasTrabalho || schedule?.DiasTrabalho || "1,2,3,4,5";
  return String(workdaysRaw)
    .split(/[,;|\s]+/)
    .map(Number)
    .includes(weekday);
}
export function remindersFor({
  employee,
  schedules = [],
  records = [],
  timeOff = [],
  now = Date.now(),
  preferences = { clock: true, interval: true },
}) {
  if (!employee || !active(employee.Ativo)) return [];
  const result = [],
    today = bahiaDay(now);
  for (const day of [shiftDate(today, -1), today]) {
    const schedule = scheduleForDay(schedules, employee.FuncionarioID, day);
    if (!schedule) continue;
    const rows = records
      .filter(
        (r) =>
          String(r.FuncionarioID) === String(employee.FuncionarioID) &&
          r.Status !== "Substituído" &&
          String(r.Data || "").slice(0, 10) === day,
      )
      .sort((a, b) => Date.parse(a.DataHora) - Date.parse(b.DataHora));
    const last = rows.at(-1),
      types = new Set(rows.map((r) => r.TipoMarcacao));
    if (types.has("SAIDA_FINAL")) continue;
    const add = (kind, due, body, event = "", expires = due + 2 * minute) => {
      if (!Number.isFinite(due) || now < due || now >= expires) return;
      result.push({
        key: `${employee.FuncionarioID}:${day}:${kind}:${event}`,
        due,
        expires,
        title: "Grupo House 190 · Seu ponto",
        body,
        view: "timeclock",
        tag: `ponto-${kind}`,
      });
    };
    const start = at(day, schedule.HoraEntrada);
    let end = at(day, schedule.HoraSaida);
    if (end <= start) end += dayMs;
    if (preferences.clock && workday(employee, schedule, day, timeOff)) {
      if (!types.has("ENTRADA"))
        add(
          "entrada",
          start,
          `Seu turno começa às ${clock(schedule.HoraEntrada)}. Lembre-se de registrar a entrada.`,
        );
      if (types.has("ENTRADA") && last?.TipoMarcacao !== "SAIDA_INTERVALO")
        add(
          "saida",
          end,
          `Seu turno está previsto para terminar às ${clock(schedule.HoraSaida)}. Ao encerrar, registre a saída.`,
        );
    }
    // Break reminders follow the latest actual break, including shifts past midnight.
    if (preferences.interval && last?.TipoMarcacao === "SAIDA_INTERVALO") {
      const duration = Number(schedule.DuracaoIntervaloMinutos);
      const flexible = active(schedule.HorarioFlexivelDoisTurnos);
      if (!flexible && !(duration > 0 && duration <= 240)) continue;
      let returnedAt = flexible
        ? at(day, schedule.HoraRetornoIntervalo)
        : Date.parse(last.DataHora) + duration * minute;
      while (returnedAt <= Date.parse(last.DataHora)) returnedAt += dayMs;
      if (!Number.isFinite(returnedAt)) continue;
      const id = last.RegistroPontoID || last.DataHora;
      if (duration >= 5) {
        const remaining = Math.max(1, Math.ceil((returnedAt - now) / minute));
        add(
          "intervalo-5",
          returnedAt - 5 * minute,
          flexible
            ? `Falta${remaining === 1 ? "" : "m"} ${remaining} minuto${remaining === 1 ? "" : "s"} para começar seu 2º turno. Prepare-se para registrar a entrada.`
            : `Falta${remaining === 1 ? "" : "m"} ${remaining} minuto${remaining === 1 ? "" : "s"} para encerrar seu intervalo. Prepare-se para registrar o retorno.`,
          id,
          returnedAt,
        );
      }
      add(
        "intervalo-fim",
        returnedAt,
        flexible
          ? "Seu 2º turno começou. Lembre-se de registrar a entrada."
          : "Seu intervalo terminou. Lembre-se de registrar o retorno ao trabalho.",
        id,
      );
    }
  }
  return result;
}
