/**
 * ==========================================================================
 * ADAPTADOR OPERACIONAL DE RH — GRUPO HOUSE 190
 * Conexão oficial do kit_ia_folgas com os dados reais do sistema
 * Estritamente sem emojis, com validação de RBAC e auditoria
 * ==========================================================================
 */

import { stripEmojis } from "./copilot.js";

export const RH_POLICIES = {
  folgas: `POLÍTICA OFICIAL DE FOLGAS — GRUPO HOUSE 190
1. Escala 5x2: Cada colaborador trabalha 5 dias e possui 2 (duas) folgas fixas semanais registradas em cadastro.
2. Escalas Provisórias: As 2 folgas fixas semanais podem ser ajustadas provisoriamente pela gerência conforme a necessidade de cobertura da unidade, movendo a folga para outra data da semana sem descontar folga extra.
3. Jornada Individual Variável: A carga horária diária segue os horários individuais cadastrados para cada colaborador em JornadasPonto.
4. Folgas Extras: Não há crédito automático mensal de folga extra. Folgas extras no saldo vêm exclusivamente de feriados, conversão de banco de horas ou ajustes manuais registrados pela gestão.
5. Repouso Semanal CLT: A escala preserva os descansos semanais remunerados e o controle transparente das ausências.`,

  trocas: `POLÍTICA OFICIAL DE TROCAS DE FOLGA — GRUPO HOUSE 190
1. Solicitação pelo Aplicativo: Toda solicitação de troca deve ser enviada exclusivamente pelo aplicativo.
2. Aprovação Gerencial: Toda troca está estritamente condicionada à aprovação prévia do gerente de loja.
3. Manutenção de Cobertura: O gerente verifica a escala e a cobertura da unidade antes de deferir a troca.
4. Ciclo Semanal: A troca ou ajuste provisório de folga fixa opera na semana solicitada e não altera permanentemente as semanas seguintes.`,

  escala: `POLÍTICA DE ESCALA E JORNADA — GRUPO HOUSE 190
1. Escala 5x2 com 2 Folgas Fixas: Cada colaborador tem 5 dias de trabalho e 2 folgas fixas na semana, com possibilidade de mudança provisória pela gestão.
2. Jornada Diária Individual: Os horários de entrada, intervalo e saída variam conforme a escala cadastrada para cada funcionário.
3. Intervalo Intrajornada: O descanso para refeição é obrigatório e respeita os horários pré-assinalados.
4. Conflitos de Escala: O sistema impede sobreposição de jornadas e escalas acima do limite permitido por lei.`,

  banco_horas: `POLÍTICA DE BANCO DE HORAS — GRUPO HOUSE 190
1. Apuração Líquida: O banco de horas apura a jornada líquida diária baseada nas marcações de ponto.
2. Compensações: Horas extras e saídas antecipadas são compensadas conforme o acordo coletivo vigente.
3. Saldo Transparente: O saldo de horas acumula mensalmente e pode ser consultado no painel do colaborador.`,

  feriados: `POLÍTICA DE FERIADOS — GRUPO HOUSE 190
1. Crédito Automático: Ao salvar um feriado ativo no sistema, é gerado crédito automático de folga para todos os colaboradores em escala.
2. Feriados Municipais: Feriados municipais vinculam-se exclusivamente à unidade/loja do município.
3. Trabalho em Feriado: Acompanhado pelo banco de horas ou folga compensatória conforme legislação aplicável.`,

  ponto: `POLÍTICA DE PONTO ELETRÔNICO — GRUPO HOUSE 190
1. Liberdade e Respeito: A marcação de ponto é livre, célere e sem exigência de validação facial.
2. Tolerância CLT: Aplica-se a tolerância legal para variações de até 5 a 10 minutos na entrada e saída.
3. Correção de Batida: Marcações esquecidas ou incompletas devem ser justificadas pelo gestor da unidade.`,

  atestados: `PROCEDIMENTOS PARA ATESTADOS E AUSÊNCIAS — GRUPO HOUSE 190
1. Prazo de Entrega: Atestados médicos ou odontológicos devem ser comunicados ao gestor em até 48 horas.
2. Lançamento no Sistema: O gestor registra a justificativa com a categoria legal 'Atestado Médico'.
3. Abono de Falta: O atestado médico legal abona a ausência sem gerar débito indevido no banco de horas.`,

  geral: `DIRETRIZES GERAIS DE PESSOAS — GRUPO HOUSE 190
- Atendimento focado em resolver a rotina operacional com precisão e segurança.
- Regra de ouro: Consultar antes de responder, nunca inventar dados e exigir confirmação para ações reais.
- Respeito à CLT, aos acordos coletivos e à dignidade de todos os colaboradores do grupo.`
};

export const hrAdapter = {
  getProfile(actor, context = {}) {
    const employees = Array.isArray(context.employees) ? context.employees : [];
    const emp = employees.find((e) => String(e.FuncionarioID || e.id || "") === String(actor.userId));
    if (!emp) {
      return {
        id: actor.userId,
        nome: actor.userName || "Colaborador",
        cargo: "Equipe",
        lojaId: actor.storeId || "",
        turno: "Padrão",
        folgaFixa: "Segunda-feira",
        perfil: actor.role || "employee"
      };
    }
    const fixedList = [
      emp.DiaFolgaPreferencial || emp.FolgaFixaSemanal,
      emp.SegundoDiaFolgaPreferencial,
    ]
      .map((d) => String(d || "").trim())
      .filter((d, idx, arr) => d && arr.indexOf(d) === idx);
    return {
      id: emp.FuncionarioID || emp.id,
      nome: emp.Nome || emp.nome,
      cargo: emp.Cargo || emp.Funcao || "Colaborador",
      lojaId: emp.LojaID || emp.lojaId || actor.storeId,
      turno: emp.Turno || "Manhã",
      folgaFixa: fixedList.join(" e ") || "Não definida",
      folgasFixas: fixedList,
      perfil: actor.role || "employee"
    };
  },

  getSchedule(actor, { from, to }, context = {}) {
    const profile = hrAdapter.getProfile(actor, context);
    const timeOff = Array.isArray(context.timeOff) ? context.timeOff : [];
    const userLeaves = timeOff.filter(
      (f) => String(f.FuncionarioID || f.funcionarioId || "") === String(actor.userId)
    );

    return {
      colaborador: profile.nome,
      periodo: { from, to },
      turno: profile.turno,
      folgaFixaSemanal: profile.folgaFixa,
      folgasFixasSemanais: profile.folgasFixas || [],
      solicitacoesPeriodo: userLeaves.map((f) => ({
        dataInicio: f.DataInicio || f.dataInicio,
        dataFim: f.DataFim || f.dataFim,
        tipo: f.TipoFolga || "Folga",
        status: f.Status || "Pendente"
      }))
    };
  },

  getTimeBank(actor, context = {}) {
    const rawBalance = context.timeBalance?.[actor.userId];
    const minutes = typeof rawBalance === "number" ? rawBalance : 0;
    const sign = minutes >= 0 ? "+" : "-";
    const absMin = Math.abs(minutes);
    const h = String(Math.floor(absMin / 60)).padStart(2, "0");
    const m = String(absMin % 60).padStart(2, "0");
    return {
      colaboradorId: actor.userId,
      saldoMinutos: minutes,
      saldoFormatado: `${sign}${h}h ${m}m`,
      status: minutes >= 0 ? "Positivo (horas a compensar)" : "Negativo (horas a cumprir)"
    };
  },

  getRequests(actor, { status = "all" }, context = {}) {
    const timeOff = Array.isArray(context.timeOff) ? context.timeOff : [];
    const swaps = Array.isArray(context.swaps) ? context.swaps : [];

    let userLeaves = timeOff.filter(
      (f) => String(f.FuncionarioID || f.funcionarioId || "") === String(actor.userId)
    );
    let userSwaps = swaps.filter(
      (s) =>
        String(s.FuncionarioOrigemID || "") === String(actor.userId) ||
        String(s.FuncionarioDestinoID || "") === String(actor.userId)
    );

    if (status !== "all") {
      userLeaves = userLeaves.filter((f) => String(f.Status || "").toLowerCase() === status.toLowerCase());
      userSwaps = userSwaps.filter((s) => String(s.Status || "").toLowerCase().includes(status.toLowerCase()));
    }

    return {
      folgas: userLeaves.map((f) => ({
        id: f.ID || f.id,
        data: f.DataInicio || f.Data,
        motivo: f.Motivo || f.TipoFolga,
        status: f.Status || "Pendente"
      })),
      trocas: userSwaps.map((s) => ({
        id: s.TrocaID || s.TrocaPrincipalID,
        origem: `${s.NomeFuncionarioOrigem} (${s.DataFolgaOrigem})`,
        destino: `${s.NomeFuncionarioDestino} (${s.DataFolgaDestino})`,
        status: s.Status || "Pendente"
      }))
    };
  },

  getPolicy(actor, { topic = "folgas" }) {
    const cleanTopic = String(topic || "folgas").toLowerCase().trim();
    return {
      topico: cleanTopic,
      conteudo: stripEmojis(RH_POLICIES[cleanTopic] || RH_POLICIES.folgas)
    };
  },

  getTeamPendingRequests(actor, context = {}) {
    if (actor.role === "employee") {
      throw Object.assign(new Error("Acesso restrito a Gerentes e Administradores."), {
        code: "PERMISSION_DENIED"
      });
    }

    const timeOff = Array.isArray(context.timeOff) ? context.timeOff : [];
    const vacations = Array.isArray(context.vacations) ? context.vacations : [];
    const swaps = Array.isArray(context.swaps) ? context.swaps : [];
    const adjustments = Array.isArray(context.adjustments)
      ? context.adjustments
      : Array.isArray(context.timeClock?.adjustments)
        ? context.timeClock.adjustments
        : [];

    let pendingLeaves = [...timeOff, ...vacations].filter((f) => {
      const st = String(f.Status || f.status || "").toLowerCase();
      return st === "pendente" || st.includes("aguardando");
    });
    let pendingSwaps = swaps.filter((s) => {
      const st = String(s.Status || s.status || "").toLowerCase();
      return st.includes("aguardando") || st === "pendente";
    });
    let pendingAdjustments = adjustments.filter((a) => {
      const st = String(a.Status || a.status || "").toLowerCase();
      return st === "pendente" || st.includes("aguardando");
    });

    if (actor.role === "manager" && actor.storeId) {
      pendingLeaves = pendingLeaves.filter((f) => String(f.LojaID || f.lojaId || "") === String(actor.storeId));
      pendingSwaps = pendingSwaps.filter((s) => String(s.LojaID || s.lojaId || "") === String(actor.storeId));
      pendingAdjustments = pendingAdjustments.filter((a) => String(a.LojaID || a.lojaId || "") === String(actor.storeId));
    }

    return {
      totalPendencias: pendingLeaves.length + pendingSwaps.length + pendingAdjustments.length,
      folgasPendentes: pendingLeaves.map((f) => ({
        id: f.ID || f.id || f.FolgaID,
        colaborador: f.NomeFuncionario || f.nome || f.FuncionarioID,
        data: f.DataInicio || f.Data || f.dataInicio,
        motivo: f.Motivo || f.TipoFolga || "Folga solicitada",
        lojaId: f.LojaID || f.lojaId || ""
      })),
      trocasPendentes: pendingSwaps.map((s) => ({
        id: s.TrocaID || s.TrocaPrincipalID,
        origem: `${s.NomeFuncionarioOrigem || s.origem || "Colaborador"} (${s.DataFolgaOrigem || s.dataOrigem || ""})`,
        destino: `${s.NomeFuncionarioDestino || s.destino || "Colaborador"} (${s.DataFolgaDestino || s.dataDestino || ""})`,
        lojaId: s.LojaID || s.lojaId || ""
      })),
      ajustesPendentes: pendingAdjustments.map((a) => ({
        id: a.ID || a.id || a.RegistroPontoID || a.AjustePontoID,
        colaborador: a.NomeFuncionario || a.nome || a.FuncionarioID,
        data: String(a.Data || a.dataHora || a.DataHoraSolicitada || "").slice(0, 10),
        horario: a.HoraSolicitada || a.Hora || (a.DataHoraSolicitada ? String(a.DataHoraSolicitada).slice(11, 16) : ""),
        motivo: a.Motivo || a.motivo || a.Observacao || "Ajuste de ponto",
        lojaId: a.LojaID || a.lojaId || ""
      }))
    };
  },

  getTeamCoverage(actor, { date }, context = {}) {
    if (actor.role === "employee") {
      throw Object.assign(new Error("Acesso restrito a Gerentes e Administradores."), {
        code: "PERMISSION_DENIED"
      });
    }

    const employees = Array.isArray(context.employees) ? context.employees : [];
    let team = employees;
    if (actor.role === "manager" && actor.storeId) {
      team = team.filter((e) => String(e.LojaID || e.lojaId || "") === String(actor.storeId));
    }

    const working = team.map((e) => `${e.Nome || e.nome} (Turno: ${e.Turno || "Manhã"})`);
    return {
      data: date,
      lojaId: actor.storeId || "Rede Geral",
      totalEquipe: team.length,
      colaboradoresEscalados: working
    };
  }
};
