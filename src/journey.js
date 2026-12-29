import {scheduleForDay, workday, active, shiftDate} from "./core/reminder-policy.js";
// Presentation only: all clock mutations stay in the existing validated flow.
const KITCHEN_LEVELS = [
  { min: 0, name: 'Ajudante da Cozinha', emoji: '', short: 'Ajudante' },
  { min: 60, name: 'Mestre do Molho', emoji: '', short: 'Molho' },
  { min: 150, name: 'Guardião da Fritadeira', emoji: '', short: 'Fritadeira' },
  { min: 300, name: 'Rei da Chapa', emoji: '', short: 'Chapa' },
  { min: 550, name: 'Pizzaiolo de Ouro', emoji: '', short: 'Pizzaiolo' },
  { min: 900, name: 'Mestre do Crocante', emoji: '', short: 'Crocante' },
  { min: 1500, name: 'Chef da House', emoji: '', short: 'Chef' },
  { min: 2500, name: 'Lenda do Foodpark', emoji: '', short: 'Lenda' }
];
const getKitchenLevel = (points = 0) => {
  let level = KITCHEN_LEVELS[0];
  let nextLevel = KITCHEN_LEVELS[1] || null;
  for (let i = 0; i < KITCHEN_LEVELS.length; i++) {
    if (points >= KITCHEN_LEVELS[i].min) {
      level = KITCHEN_LEVELS[i];
      nextLevel = KITCHEN_LEVELS[i + 1] || null;
    }
  }
  const currentMin = level.min;
  const nextMin = nextLevel ? nextLevel.min : currentMin;
  const progress = nextLevel ? Math.min(100, Math.max(0, Math.round(((points - currentMin) / (nextMin - currentMin)) * 100))) : 100;
  return { level, nextLevel, progress, pointsNeeded: nextLevel ? Math.max(0, nextLevel.min - points) : 0 };
};
const $ = (s) => document.querySelector(s);
const list = (x) => Array.isArray(x) ? x : [];
const esc = (x) => String(x ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const time = (d = new Date()) => new Date(d).toLocaleTimeString('pt-BR',{timeZone:'America/Bahia',hour:'2-digit',minute:'2-digit'});
const dateKey = (d = new Date()) => new Intl.DateTimeFormat('en-CA',{timeZone:'America/Bahia',year:'numeric',month:'2-digit',day:'2-digit'}).format(d);
let teamLayout = 'quadro';
let data = {}, unit = '', teamFilter = 'todos', search = '', mode = 'dia', anchor = dateKey();
const names = {trabalhando:'Trabalhando',intervalo:'Em intervalo',ausente:'Sem entrada',folga:'Folga',concluido:'Encerrado'};
const colors = {trabalhando:'#71cbb0',intervalo:'#ecd47c',ausente:'#eea69e',folga:'#c7b4eb',concluido:'#9bbce5'};
const storeId = s => String(s.LojaID || s.lojaId || '').trim();
const storeName = s => String(s.NomeLoja || s.nomeLoja || s.Nome || s.nome || '').trim();
function stores() {
 const unique = new Map();
 for (const s of list(data.stores)) {
  const id = storeId(s);
  if (id && (!unique.has(id) || !storeName(unique.get(id)))) unique.set(id,s);
 }
 for (const p of list(data.employees)) {
  if (p.Ativo !== undefined && !active(p.Ativo)) continue;
  const id = String(p.LojaID || p.lojaId || '').trim();
  const name = String(p.NomeLoja || p.nomeLoja || '').trim();
  if (id && !unique.has(id)) {
   unique.set(id, { LojaID: id, NomeLoja: name || `Loja ${id}` });
  }
 }
 return [...unique.values()];
}
function personUnit(p) { return String(p.NomeLoja || '').trim() || storeName(stores().find(s=>storeId(s)===String(p.LojaID)) || {}) || 'Unidade não informada'; }
function uniquePeople(people) {
 const seen=new Set();
 return people.filter(p=>{const id=String(p.FuncionarioID || p.funcionarioId || '');if(!id)return true;if(seen.has(id))return false;seen.add(id);return true;});
}
function isInactiveEmployeeId(id) {
 const key = String(id || '');
 if (!key) return false;
 const emp = list(data.employees).find(p => String(p.FuncionarioID || p.funcionarioId || '') === key);
 return Boolean(emp && emp.Ativo !== undefined && !active(emp.Ativo));
}
function rows() { return data.manager ? uniquePeople(list(data.presence?.presence)).filter(p => (p.Ativo === undefined || active(p.Ativo)) && !isInactiveEmployeeId(p.FuncionarioID) && (!unit || String(p.LojaID) === unit)) : []; }
function delay(p) {
 const expected=String(p.horarioEscala || '').match(/(\d{2}):(\d{2})/), actual=String(p.entryTime || '').match(/^(\d{2}):(\d{2})/);
 if(!expected || !actual) return 0;
 const difference=(Number(actual[1])*60+Number(actual[2]))-(Number(expected[1])*60+Number(expected[2]));
 return Math.max(0, difference>720?difference-1440:difference < -720?difference+1440:difference);
}
function avatar(p) { return `<span class="j-avatar" style="--avatar:${colors[p.status] || '#c7b4eb'}">${esc((p.Nome || '?').split(' ').filter(Boolean).slice(0,2).map(x=>x[0]).join(''))}</span>`; }
function person(p) {
 const status=names[p.status] || p.statusLabel || 'Sem informação';
 const detail=p.status==='intervalo' ? `Intervalo desde ${p.lastPunchTime || '—'}${p.breakReturnTime ? ' · Retorno '+p.breakReturnTime : ''}` : p.entryTime ? [`Entrada ${p.entryTime}`,p.elapsedTexto && `${p.elapsedTexto} trabalhados`].filter(Boolean).join(' · ') : p.statusLabel !== status ? p.statusLabel : '';
 const metadata=[String(p.Cargo || '').trim(),personUnit(p)].filter(Boolean).filter((v,i,a)=>a.findIndex(x=>x.toLocaleLowerCase('pt-BR')===v.toLocaleLowerCase('pt-BR'))===i);
 const pPts = Number(p.Pontos || p.kitchenPoints || 0);
 const pLevel = pPts ? getKitchenLevel(pPts).level : null;
 const kitchenTag = pLevel ? ` <span class="j-kitchen-tag">${esc(pLevel.short || pLevel.name)}</span>` : '';
 return `<article class="j-person">${avatar(p)}<div><strong>${esc(p.Nome || 'Colaborador')}${kitchenTag}</strong><small>${metadata.map(esc).join(' · ')}</small>${detail?`<span>${esc(detail)}</span>`:''}</div><span class="j-status" style="--status:${colors[p.status] || '#c7b4eb'}">${esc(status)}</span></article>`;
}
function unitSelect() { return data.manager ? `<label class="j-unit"><span>Unidade</span><select data-j-unit aria-label="Selecionar unidade"><option value="">Todas as unidades</option>${stores().map(s=>`<option value="${esc(storeId(s))}" ${storeId(s)===unit?'selected':''}>${esc(storeName(s) || 'Unidade sem nome')}</option>`).join('')}</select></label>` : ''; }
const ownId = () => String(data.user?.FuncionarioID || data.user?.funcionarioId || '');
const dateLabel = day => day ? new Date(day.slice(0,10)+'T12:00:00Z').toLocaleDateString('pt-BR',{timeZone:'America/Bahia',day:'2-digit',month:'short'}) : 'Data não informada';
const reqDateLabel = raw => {
 const s = String(raw || '').trim();
 if (!s) return '';
 if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
  const [y, m, d] = s.split('-');
  return `${d}/${m}/${y}`;
 }
 const dt = new Date(s);
 return Number.isNaN(dt.getTime()) ? '' : dt.toLocaleDateString('pt-BR', { timeZone: 'America/Bahia', day: '2-digit', month: '2-digit', year: 'numeric' });
};
const norm = text => String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
const scoped = items => list(items).filter(x => {
 if (isInactiveEmployeeId(x.FuncionarioID || x.funcionarioId)) return false;
 return data.manager ? (!unit || String(x.LojaID || list(data.employees).find(p=>String(p.FuncionarioID)===String(x.FuncionarioID))?.LojaID || '') === unit) : String(x.FuncionarioID) === ownId();
});
const approved = x => ['aprovada','concluida'].includes(norm(x.Status));
function emptyState(text, detail='') { return `<div class="w-empty"><span aria-hidden="true">◇</span><strong>${esc(text)}</strong>${detail?`<p>${esc(detail)}</p>`:''}</div>`; }
function leaveItems(items, manager=false) {
 return items.map(x=>{
  const type = esc(manager ? x.TipoFolga || 'Folga' : x.TipoFolga || 'Folga solicitada');
  const reason = String(x.Motivo || '').trim();
  const isDuplicateReason = reason && norm(reason) === norm(x.TipoFolga);
  const detail = isDuplicateReason ? (approved(x) ? 'Solicitação confirmada pela liderança' : 'Aguardando decisão da liderança') : (reason || 'Acompanhe a decisão da gestão');
  const reqAt = reqDateLabel(x.DataSolicitacao || x.DataCriacao || x.CriadoEm || x.DataEnvio || x.DataAtualizacao);
  return `<div class="w-request"><div class="w-date"><strong>${esc(dateLabel(x.DataInicio))}</strong><small>${x.DataFim && x.DataFim!==x.DataInicio?'até '+esc(dateLabel(x.DataFim)):esc(manager?x.TipoFolga || 'Folga':'Solicitação')}</small></div><div class="w-request-body"><strong>${type}</strong><small>${esc(manager?x.NomeLoja || '':detail)}${reqAt ? ` · Solicitado em ${esc(reqAt)}` : ''}</small></div><span class="w-badge ${approved(x)?'ok':'wait'}">${esc(x.Status || 'Pendente')}</span></div>`;
 }).join('');
}
function managerCommand() {
 const r=rows(), late=r.filter(p=>delay(p)>0).length, missing=r.filter(p=>p.status==='ausente').length;
 const requests=unit ? scoped(data.timeOff).filter(x=>norm(x.Status)==='pendente').length : Number(data.pendingCounts?.total || 0), incomplete=scoped(data.incompletePunches || data.pending).length;
 const latePeople=r.filter(p=>delay(p)>0).sort((a,b)=>delay(b)-delay(a));
 const missingPeople=r.filter(p=>p.status==='ausente');
 const priority=[
  {count:requests,label:requests===1?'solicitação aguardando decisão':'solicitações aguardando decisão',detail:unit?'Pedidos de folga nesta unidade':[data.pendingCounts?.timeOff&&`${data.pendingCounts.timeOff} ${data.pendingCounts.timeOff===1?'folga':'folgas'}`,data.pendingCounts?.clock&&`${data.pendingCounts.clock} ${data.pendingCounts.clock===1?'ponto':'pontos'}`,data.pendingCounts?.swaps&&`${data.pendingCounts.swaps} ${data.pendingCounts.swaps===1?'troca':'trocas'}`].filter(Boolean).join(' · '),view:'pending-center',pendingFilter:'all',action:'Revisar'},
  {count:incomplete,label:incomplete===1?'ponto incompleto':'pontos incompletos',detail:'Marcações anteriores para conferir',view:'pending-center',pendingFilter:'clock',action:'Corrigir ponto'},
  {count:late,label:late===1?'entrada atrasada':'entradas atrasadas',detail:latePeople.slice(0,2).map(p=>`${p.Nome} · ${delay(p)} min após`).join(' / '),view:'live-team',teamFilter:'atrasados',action:'Ver equipe'},
  {count:missing,label:missing===1?'pessoa ainda sem entrada':'pessoas ainda sem entrada',detail:missingPeople.slice(0,3).map(p=>p.Nome).join(', '),view:'live-team',teamFilter:'ausente',action:'Conferir'},
 ].filter(item=>item.count>0);
 const currentDate=new Date().toLocaleDateString('pt-BR',{timeZone:'America/Bahia',weekday:'long',day:'2-digit',month:'long'});
 return `<section class="j-command"><div class="j-command-head"><div><span class="eyebrow">GRUPO HOUSE 190 / OPERAÇÃO</span><h2>O que precisa da sua decisão</h2><p>${esc(currentDate)}</p></div>${unitSelect()}</div><div class="j-priority-list">${priority.map(item=>`<button data-view-target="${item.view}"${item.pendingFilter?` data-pending-filter-target="${item.pendingFilter}"`:''}${item.teamFilter?` data-jump-team="${item.teamFilter}"`:''}><strong>${item.count}</strong><span>${esc(item.label)}</span>${item.detail?`<small>${esc(item.detail)}</small>`:''}<b>${item.action} →</b></button>`).join('') || '<div class="j-all-clear"><span>✓</span><div><strong>Nenhuma pendência crítica agora</strong><small>A equipe está dentro do previsto para esta seleção.</small></div></div>'}</div><div class="j-command-actions"><button class="btn btn-secondary" data-view-target="calendar">Abrir calendário</button><button class="btn btn-primary" data-view-target="scheduler">Planejar próximas folgas</button></div></section>`;
}

function renderOperationalNoticeCard() {
 const notices = list(data.announcements);
 const userStore = String(data.user?.LojaID || data.user?.lojaId || '');
 const applicable = notices.filter(n => {
  if (unit && n.LojaID && String(n.LojaID) !== unit) return false;
  if (!data.manager && userStore && n.LojaID && String(n.LojaID) !== userStore) return false;
  return true;
 });

 const latest = applicable[0];
 if (!latest && !data.manager) return '';

 if (!latest && data.manager) {
  return `<article class="j-card operational-notice-card empty-notice">
   <div class="j-card-top">
    <div>
     <span class="eyebrow">MURAL DA CASA · ORIENTAÇÃO DO TURNO</span>
     <h3>Avisos da Operação</h3>
    </div>
    <button class="btn btn-ghost" data-j-new-notice>+ Novo Comunicado</button>
   </div>
   <p class="notice-desc">Nenhum aviso operacional ativo no momento para esta seleção.</p>
  </article>`;
 }

 const isAcked = !!latest.jaLido;
 const requiresAck = !!latest.ExigeConfirmacao;
 const tipo = esc(latest.Tipo || 'Aviso Operacional');
 const st = stores().find(s => storeId(s) === String(latest.LojaID));
 const storeLabel = latest.LojaID ? (st ? storeName(st) : 'Unidade') : 'Todas as Unidades';
 const totalReads = Number(latest.totalLeituras || 0);

 return `<article class="j-card operational-notice-card" data-notice-id="${esc(latest.ComID)}">
  <div class="j-card-top">
   <div>
    <div class="notice-badges">
     <span class="eyebrow">MURAL DA CASA</span>
     <span class="notice-type-chip">${tipo}</span>
     <span class="notice-store-chip">${esc(storeLabel)}</span>
    </div>
    <h3 class="notice-title">${esc(latest.Titulo)}</h3>
   </div>
   ${data.manager ? `
    <div class="notice-head-actions">
     <button type="button" class="notice-reads-btn" data-j-notice-reads="${esc(latest.ComID)}" title="Ver colaboradores que confirmaram ciência">
      Ciência: <strong>${totalReads}</strong> ↗
     </button>
     <button type="button" class="notice-del-btn" data-j-delete-notice="${esc(latest.ComID)}" title="Excluir comunicado">✕</button>
     <button type="button" class="btn btn-ghost" data-j-new-notice>+ Novo</button>
    </div>
   ` : ''}
  </div>
  <div class="notice-body">
   <p>${esc(latest.Corpo)}</p>
  </div>
  <div class="notice-footer">
   <span class="notice-meta">Publicado por ${esc(String(latest.Autor || 'Gerência').split('@')[0])}</span>
   <div style="display: flex; align-items: center; gap: 8px;">
    ${data.manager ? `<button type="button" class="btn btn-ghost" data-j-notice-reads="${esc(latest.ComID)}" style="font-size: 11.5px; padding: 4px 8px; color: #4338ca; font-weight: 700;">Ver leituras (${totalReads}) ↗</button>` : ''}
    ${requiresAck ? (
    isAcked 
     ? `<span class="notice-acked-badge">✓ Ciente</span>`
     : `<button class="btn btn-primary btn-ack-notice" data-j-ack-notice="${esc(latest.ComID)}">Confirmar Ciência</button>`
   ) : `<span class="notice-info-badge">Informativo</span>`}
   </div>
  </div>
 </article>`;
}

function renderCraqueDaSemanaCard() {
 const recs = list(data.recognitions);
 const userStore = String(data.user?.LojaID || data.user?.lojaId || '');
 const applicable = recs.filter(r => {
  if (unit && r.LojaID && String(r.LojaID) !== unit) return false;
  if (!data.manager && userStore && r.LojaID && String(r.LojaID) !== userStore) return false;
  return true;
 });

 const latest = applicable[0];
 if (!latest && !data.manager) {
  return '';
 }

 if (!latest && data.manager) {
  return `<article class="j-card craque-card craque-empty" style="padding: 10px 14px; margin-bottom: 12px; border-radius: 14px;">
   <div class="j-card-top" style="margin-bottom: 0;">
    <div>
     <span class="eyebrow" style="color: #b45309; font-size: 10.5px;">RECONHECIMENTO OPERACIONAL</span>
     <h4 style="margin: 1px 0 0; font-size: 14px; font-weight: 700; color: #78350f;">Destaque da Semana</h4>
    </div>
    <button type="button" class="btn btn-ghost" data-j-manage-recognitions>Ver todos · ${applicable.length}</button><button class="btn btn-ghost" data-j-new-recognition style="font-size: 12px; padding: 4px 10px; min-height: 32px;">+ Indicar</button>
   </div>
  </article>`;
 }

 const initials = String(latest.NomeFuncionario || 'D')
  .split(' ')
  .filter(Boolean)
  .slice(0, 2)
  .map(w => w[0].toUpperCase())
  .join('');

 return `<article class="j-card craque-card">
  <div class="j-card-top">
   <div>
    <span class="eyebrow craque-eyebrow">DESTAQUE DA SEMANA · ${esc(latest.Semana || 'Semana')}</span>
    <h3 class="craque-title">${esc(latest.NomeFuncionario)}</h3>
   </div>
   ${data.manager ? `
    <div class="craque-head-actions">
     <button type="button" class="btn btn-ghost" data-j-manage-recognitions>Ver todos · ${applicable.length}</button>
     <button type="button" class="btn btn-ghost" data-j-notify-recognition="${esc(latest.ReconhecimentoID)}">Avisar colaborador</button>
     <button type="button" class="craque-del-btn" data-j-delete-recognition="${esc(latest.ReconhecimentoID)}" title="Excluir destaque">✕</button>
     <button type="button" class="btn btn-ghost" data-j-new-recognition style="font-size: 12px; padding: 4px 10px; min-height: 32px;">+ Indicar</button>
    </div>
   ` : ''}
  </div>
  <div class="craque-profile">
   <div class="craque-avatar">${esc(initials)}</div>
   <div class="craque-info">
    <span class="craque-role">${esc(latest.Cargo || 'Colaborador')} · ${esc(latest.NomeLoja || 'House 190')}</span>
    <span class="craque-category-badge">${esc(latest.Categoria || 'Destaque')}</span>
   </div>
  </div>
  <blockquote class="craque-quote">"${esc(latest.Motivo)}"</blockquote>
  <div class="craque-footer">
   <span>Homenageado por <strong>${esc(String(latest.AtribuidoPor || 'Liderança').split('@')[0])}</strong></span>
  </div>
 </article>`;
}

function operation() {
 const r=rows(), present=r.filter(p=>['trabalhando','intervalo'].includes(p.status));
 const alerts=r.filter(p=>p.alertMessage || delay(p)>0 || p.status==='ausente');
 const missing=scoped(data.pending), requests=scoped(data.timeOff).filter(x=>norm(x.Status)==='pendente');
 const ready=!!data.presence, pct=r.length?Math.round(present.length/r.length*100):0;
 const upcoming=scoped(data.timeOff).filter(x=>approved(x)&&String(x.DataFim || x.DataInicio)>=dateKey()).sort((a,b)=>String(a.DataInicio).localeCompare(String(b.DataInicio))).slice(0,5);
 return `<div class="w-summary">
 ${[['trabalhando','Em operação',r.filter(p=>p.status==='trabalhando').length],['intervalo','No intervalo',r.filter(p=>p.status==='intervalo').length],['ausente','Sem entrada',r.filter(p=>p.status==='ausente').length],['atrasados','Entradas atrasadas',r.filter(p=>delay(p)>0).length]].map(([filter,label,count])=>`<button data-j-open-team="${filter}" class="w-stat"><span>${label}</span><strong>${ready?count:'—'}</strong><small>Ver pessoas <span aria-hidden="true">↗</span></small></button>`).join('')}
 </div>${renderOperationalNoticeCard()}${renderCraqueDaSemanaCard()}<article class="j-card w-queue"><div class="j-card-top"><div><span class="eyebrow">CENTRAL DE DECISÕES</span><h3>Pendências da operação</h3></div><span class="w-badge wait">${data.coreReady?requests.length+missing.length:'…'} para revisar</span></div>
 <div class="w-queue-tabs"><button data-view-target="pending-center"><strong>${data.coreReady?requests.length:'—'}</strong> pedidos de folga <span>↗</span></button><button data-view-target="timeclock"><strong>${data.pending?missing.length:'—'}</strong> pontos incompletos <span>↗</span></button></div>
 ${missing.slice(0,3).map(x=>`<div class="w-task"><span class="w-task-mark">!</span><div><strong>${esc(x.NomeFuncionario || x.Nome)}</strong><small>${esc(dateLabel(x.Data))} · Ponto incompleto</small><p>Conferir as marcações antes de fechar as horas.</p></div><button class="btn btn-secondary" data-j-clock="${esc(x.FuncionarioID)}" data-j-day="${esc(x.Data)}">Conferir</button></div>`).join('')}
 ${requests.slice(0,3).map(x=>{const reqAt=reqDateLabel(x.DataSolicitacao || x.DataCriacao || x.CriadoEm || x.DataEnvio || x.DataAtualizacao); return `<div class="w-task"><span class="w-task-mark neutral">✓</span><div><strong>${esc(x.NomeFuncionario)}</strong><small>${esc(dateLabel(x.DataInicio))} · ${esc(x.TipoFolga || 'Folga')}</small>${reqAt ? `<span class="table-sub-date">Solicitado em ${esc(reqAt)}</span>` : ''}<p>${esc(x.Motivo || 'Aguardando sua decisão')}</p></div><button class="btn btn-secondary" data-action="approve" data-id="${esc(x.FolgaID)}">Analisar</button></div>`;}).join('')}
 ${!requests.length&&!missing.length?emptyState(data.coreReady?'Nenhum pedido nesta seleção':'Carregando solicitações',data.pending?'As conferências de ponto também estão em dia.':'A conferência dos registros de ponto está sendo carregada.') : ''}
 <button class="btn btn-ghost" data-view-target="pending-center">Abrir central de pendências →</button></article>
 <article class="j-card w-live"><div class="j-card-top"><div><span class="eyebrow">PRESENÇA</span><h3>Agora na unidade</h3><small>${ready?`${present.length} de ${r.length} presentes · ${pct}% da equipe`:'Consultando as marcações…'}</small></div><span class="j-live"><i></i> HOJE</span></div>${present.slice(0,4).map(person).join('')||emptyState(ready?'Ninguém com turno aberto':'Carregando equipe')}
 <button class="btn btn-ghost" data-j-open-team="todos">Consultar toda a equipe →</button></article>
 <article class="j-card w-alerts"><div class="j-card-top"><div><span class="eyebrow">ACOMPANHAMENTO</span><h3>Entradas e alertas</h3></div><span class="w-badge wait">${ready?alerts.length:'—'}</span></div>${alerts.slice(0,4).map(p=>`<div class="w-task"><span class="w-task-mark">!</span><div><strong>${esc(p.Nome)}</strong><small>${esc(p.alertMessage || (delay(p)>0?`${delay(p)} min após o horário previsto`:'Entrada ainda não registrada'))}</small><p>${esc(p.horarioEscala || 'Confira a escala cadastrada')}</p></div><button class="btn btn-ghost" data-j-clock="${esc(p.FuncionarioID)}">Ponto ↗</button></div>`).join('')||emptyState(ready?'Nenhum alerta nesta seleção':'Consultando horários')}
 <p class="w-footnote">Sem entrada pede conferência: a pessoa pode ter um turno mais tarde ou ter esquecido a marcação.</p></article>
 <article class="j-card w-upcoming"><div class="j-card-top"><div><span class="eyebrow">PLANEJAMENTO</span><h3>Próximas folgas aprovadas</h3></div><button class="btn btn-ghost" data-view-target="calendar">Calendário ↗</button></div>${leaveItems(upcoming,true)||emptyState('Nenhuma folga aprovada nos próximos dias','Folgas fixas recorrentes podem ser consultadas no calendário.')}</article>`;
}
function personal() {
 const d=data.clock, marks=list(d?.todayRecords), days=list(d?.days);
 const today=days.find(x=>x.data===(d?.date || dateKey())) || (d?._quick?d.summary:null);
 const me=list(data.employees).find(x=>String(x.FuncionarioID)===ownId()) || {};
 const flex=!!d?.flexibleTwoShifts;
 const labels=flex?['Entrada 1','Saída 1','Entrada 2','Saída 2']:['Entrada','Intervalo','Retorno','Saída'];
 const types=['ENTRADA','SAIDA_INTERVALO','RETORNO_INTERVALO','SAIDA_FINAL'];
 const nextLabel=labels[types.indexOf(d?.nextAction)] || 'Consultar ponto';
 const requests=scoped(data.timeOff).sort((a,b)=>String(b.DataCriacao || b.DataInicio).localeCompare(String(a.DataCriacao || a.DataInicio)));
 const coming=requests.filter(x=>approved(x)&&String(x.DataFim || x.DataInicio)>=dateKey()).sort((a,b)=>String(a.DataInicio).localeCompare(String(b.DataInicio)));
 const mineBalance=list(data.balance?.employees).find(x=>String(x.FuncionarioID)===ownId());
 const balance=mineBalance?.saldoTexto || data.balance?.totalTexto;
 const isDebit = String(balance || '').trim().startsWith('-');
 const isCredit = String(balance || '').trim().startsWith('+');
 const balanceClass = isDebit ? 'balance-debit' : isCredit ? 'balance-credit' : '';
 const fixedDays = [me.DiaFolgaPreferencial,me.SegundoDiaFolgaPreferencial].filter(Boolean).join(' e ');
 const isExitAction = d?.nextAction === 'SAIDA_FINAL' || d?.nextAction === 'SAIDA_INTERVALO';
 let breakAlertHtml = '';
 if (d?.nextAction === 'RETORNO_INTERVALO') {
  const breakPunch = marks.find(x => x.TipoMarcacao === 'SAIDA_INTERVALO');
  if (breakPunch?.DataHora) {
   const dur = Number(d.breakDurationMinutes || 60);
   const endMs = Date.parse(breakPunch.DataHora) + dur * 60000;
   const leftMin = Math.ceil((endMs - Date.now()) / 60000);
   if (leftMin <= 5 && leftMin > 0) {
    breakAlertHtml = `<div class="clock-interval-warning" style="margin:10px 0;padding:8px 12px;background:rgba(255,149,0,0.15);border:1px solid rgba(255,149,0,0.35);border-radius:12px;font-size:13px;font-weight:600;color:#c96a00;display:flex;align-items:center;gap:6px;"><span>Faltam <strong>${leftMin} min</strong> para terminar seu intervalo! Prepare-se para o retorno.</span></div>`;
   } else if (leftMin <= 0) {
    breakAlertHtml = `<div class="clock-interval-warning" style="margin:10px 0;padding:8px 12px;background:rgba(255,59,48,0.15);border:1px solid rgba(255,59,48,0.35);border-radius:12px;font-size:13px;font-weight:600;color:#d70015;display:flex;align-items:center;gap:6px;"><span>Seu intervalo terminou! Registre seu retorno agora.</span></div>`;
   }
  }
 }
 return `<article class="j-card w-myday"><div class="j-card-top"><div><span class="eyebrow">${flex?'MINHA JORNADA · DOIS TURNOS':'MINHA JORNADA'}</span><h3>${!d?'Carregando seu ponto…':d.loadError?'Não foi possível carregar o ponto':d.offToday?'Hoje você está de folga':!d.nextAction&&marks.length?'Jornada concluída':!d.nextAction?'Consulte suas marcações':'Sua próxima marcação'}</h3></div><span class="w-badge ${d?.loadError?esc(d.loadError):d?.nextAction==='RETORNO_INTERVALO'?'wait':'ok'}">${esc(d?.date?dateLabel(d.date):dateLabel(dateKey()))}</span></div>
 <div class="w-next-action"><strong>${!d?'Aguarde a sincronização':d.loadError?'Tente atualizar':d.offToday?'Descanso previsto':d.nextAction?nextLabel:marks.length?'Tudo registrado':'Sem marcações'}</strong><p>${d?.loadError?esc(d.loadError):d?.nextAction==='RETORNO_INTERVALO'?(flex?'Ao iniciar o segundo turno, registre sua entrada.':'Ao voltar do intervalo, registre seu retorno.'):d?.nextAction?'Abra o ponto para confirmar sua foto e localização.':'Consulte suas marcações e solicite uma correção quando necessário.'}</p>${breakAlertHtml}</div>
 <div class="w-punches">${types.map((k,i)=>{const mark=marks.find(x=>x.TipoMarcacao===k);return `<div class="${mark?'done':d?.nextAction===k?'next':''}"><i>${mark?'✓':i+1}</i><strong>${esc(labels[i])}</strong><time>${mark?esc(time(mark.DataHora)):'—'}</time></div>`}).join('')}</div>
 ${d?.nextAction ? `<button class="btn btn-primary j-wide${isExitAction?' btn-punch-exit':''}" data-j-punch="${esc(d.nextAction)}" aria-label="Bater ponto: ${esc(nextLabel)}"><span>Bater ponto · ${esc(nextLabel)}</span> <span aria-hidden="true">◉</span></button>` : `<button class="btn btn-primary j-wide" data-view-target="timeclock"><span>${d?.loadError ? 'Tentar carregar meu ponto' : 'Conferir meus registros'}</span> <span aria-hidden="true">↗</span></button>`}
 ${today?.incompleto?'<p class="w-footnote">Há marcações para conferir. Abra o ponto e solicite a correção.</p>':''}</article>
 ${renderOperationalNoticeCard()}
 <article class="j-card w-wallet"><div class="j-card-top"><div><span class="eyebrow">MEUS DIREITOS E SALDOS</span><h3>Folgas e horas</h3></div><span class="w-fixed-off-badge">${fixedDays.includes(' e ') ? 'Folgas:' : 'Folga:'} <strong>${esc(fixedDays || 'Não cadastrada')}</strong></span></div><div class="w-wallet-values"><div class="w-wallet-tile" data-view-target="timeoff" role="button" tabindex="0"><div class="w-wallet-tile-head"><span>Folgas extras disponíveis</span><button type="button" class="leave-balance-eye-btn" data-j-leave-balance-info="${esc(ownId())}" title="Ver origem de cada folga extra" aria-label="Ver origem das minhas folgas extras"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="2.8"/></svg></button></div><strong>${data.coreReady?esc(me.SaldoFolgas ?? '—'):'—'}</strong><small>Ver minhas folgas ↗</small></div><button data-view-target="timeclock"${isDebit?' class="is-debit"':isCredit?' class="is-credit"':''}><span>Banco de horas</span><strong class="${balanceClass}">${esc(balance || '—')}</strong><small>${mineBalance?.desde?'Desde '+esc(dateLabel(mineBalance.desde)):'Abra o ponto para conferir o período'} ↗</small></button></div><div class="w-actions"><button class="btn btn-secondary" data-j-request-leave>Pedir folga</button><button class="btn btn-secondary" data-view-target="vacations">Pedir férias</button><button class="btn btn-secondary" data-j-medical-leave>Enviar atestado</button><button class="btn btn-secondary" data-j-request-vale>Pedir vale</button></div></article>
 <article class="j-card w-myrequests"><div class="j-card-top"><div><span class="eyebrow">ACOMPANHAMENTO</span><h3>Meus pedidos</h3></div><button class="btn btn-ghost" data-view-target="pending-center">Ver todos ↗</button></div>${leaveItems(requests.slice(0,4))||emptyState(data.coreReady?'Você ainda não tem pedidos':'Carregando seus pedidos','Peça uma folga e acompanhe a decisão por aqui.')}<div class="w-next-leave"><span>Próxima folga aprovada</span><strong>${coming.length?esc(dateLabel(coming[0].DataInicio)):'Nenhuma agendada'}</strong></div></article>`;
}
function teamResults(r) {
 if(teamLayout==='lista') return r.map(person).join('') || emptyState('Nenhuma pessoa nesta seleção');
 const groups=[...Object.keys(names),...new Set(r.map(p=>p.status).filter(k=>!names[k]))];
 return `<div class="v-team-board">${groups.filter(k=>r.some(p=>p.status===k)).map(k=>`<section class="v-team-column" style="--column-color:${colors[k] || '#b5bfcc'}"><header><span>${esc(names[k] || 'Outros registros')}</span><strong>${r.filter(p=>p.status===k).length}</strong></header>${r.filter(p=>p.status===k).map(p=>`<div class="v-team-card">${person(p)}<button class="btn btn-ghost" data-j-clock="${esc(p.FuncionarioID)}">Conferir marcações ↗</button></div>`).join('')}</section>`).join('') || emptyState('Nenhuma pessoa nesta seleção')}</div>`;
}
function unitOverview() {
 if(!data.manager || stores().length<2) return '';
 return `<section class="v-units"><div class="v-section-label">VISÃO POR UNIDADE <span>Selecione para filtrar o painel</span></div><div class="v-unit-grid">${stores().map(s=>{const id=storeId(s), people=uniquePeople(list(data.presence?.presence)).filter(p=>String(p.LojaID)===id), working=people.filter(p=>p.status==='trabalhando').length, onBreak=people.filter(p=>p.status==='intervalo').length;return `<button data-j-unit-card="${esc(id)}" aria-pressed="${unit===id}"><strong>${esc(storeName(s)||'Unidade sem nome')}</strong><div class="v-unit-meter" aria-hidden="true"><i style="width:${people.length?working/people.length*100:0}%"></i><b style="width:${people.length?onBreak/people.length*100:0}%"></b></div><small>${data.presence?`${working} trabalhando · ${onBreak} no intervalo`:'Aguardando registros'} <span>↗</span></small></button>`}).join('')}</div></section>`;
}
// Stable throughout the local day; advances at midnight in Bahia, not UTC.
const DAILY_QUOTES = ["Hoje, faça bem o que está ao seu alcance. O cuidado de cada um fortalece a equipe.", "Seu trabalho tem valor. Um detalhe bem cuidado pode transformar o dia de alguém.", "Um bom turno começa com respeito, atenção e parceria. Conte com a sua equipe.", "Não precisa fazer tudo de uma vez. Um passo bem feito já faz o dia avançar.", "Quem cuida dos detalhes ajuda a construir grandes resultados. Seu capricho faz diferença.", "Comunicar com clareza e ouvir com atenção também é trabalhar em equipe.", "Hoje é uma nova oportunidade de aprender, colaborar e reconhecer o que deu certo.", "O melhor resultado nasce quando ninguém precisa fazer tudo sozinho.", "Seu esforço aparece no cuidado com cada entrega. Valorize o caminho que está construindo.", "Trabalhar com atenção é cuidar de você, dos colegas e de quem confia na nossa equipe.", "Pequenos avanços também merecem reconhecimento. Perceba o que você já conquistou.", "Qualidade se constrói no dia a dia, com calma para pensar e cuidado para fazer.", "Gentileza também faz parte de um bom trabalho. Ela muda o clima de todo o turno.", "Uma equipe forte compartilha conhecimento, pede ajuda e comemora junto.", "Hoje, escolha um detalhe para fazer ainda melhor. A evolução começa assim.", "Seu jeito de colaborar pode tornar o dia de um colega mais leve.", "Organização abre espaço para trabalhar melhor. Comece pelo próximo passo.", "Um dia difícil não apaga o valor do seu trabalho. Siga com cuidado e conte com apoio.", "O cuidado que você coloca no trabalho chega até quem está do outro lado da entrega.", "Cada pessoa contribui de um jeito. A sua presença importa para esta equipe.", "Reconhecer um colega também é construir um lugar melhor para trabalhar.", "Dedicação e respeito deixam marcas positivas. Continue construindo as suas.", "Uma boa rotina combina atenção, parceria e espaço para aprender.", "Faça uma coisa de cada vez, com presença. Constância também é uma conquista.", "O trabalho ganha força quando a equipe se escuta e se ajuda.", "Hoje, leve com você o que aprendeu ontem e dê espaço para aprender algo novo.", "O resultado importa, e o cuidado com as pessoas durante o caminho também.", "Seu empenho não precisa ser perfeito para ter valor. Aprender faz parte do processo.", "Bom trabalho é aquele que une responsabilidade, respeito e colaboração.", "Cada turno traz uma chance de contribuir e crescer. Aproveite a sua, no seu ritmo.", "Um gesto de apoio pode mudar o dia de alguém. Que tal começar por aí?", "Você faz parte do que a House constrói todos os dias. Obrigado por somar."];
function dailyMotivationalQuote(now = new Date()) {
 const day = dateKey(now);
 const index = Math.floor(Date.parse(`${day}T12:00:00Z`) / 86400000);
 return DAILY_QUOTES[index % DAILY_QUOTES.length];
}
const animatedRecognitions = new Set();
function currentEmployeeRecognition(now = new Date()) {
 const employeeId = ownId();
 if (!employeeId) return null;
 const today = dateKey(now), weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
 const start = shiftDate(today, -((weekday + 6) % 7)), end = shiftDate(start, 6);
 const userStore = String(data.user?.LojaID || data.user?.lojaId || '');
 return list(data.recognitions).filter(row => {
  if (String(row.FuncionarioID || '') !== employeeId || row.Ativo !== undefined && !active(row.Ativo)) return false;
  if (userStore && row.LojaID && String(row.LojaID) !== userStore) return false;
  if (row.SemanaInicio && row.SemanaFim) return row.SemanaInicio <= today && row.SemanaFim >= today;
  const created = new Date(row.CriadoEm || row.DataCriacao || '');
  if (!Number.isFinite(created.getTime())) return false;
  const day = dateKey(created);
  return day >= start && day <= today && day <= end;
 }).sort((a,b) => String(b.CriadoEm || b.DataCriacao || '').localeCompare(String(a.CriadoEm || a.DataCriacao || '')) || String(b.ReconhecimentoID || '').localeCompare(String(a.ReconhecimentoID || '')))[0] || null;
}
function personalRecognition() {
 const recognition = currentEmployeeRecognition();
 if (!recognition) return '';
 const key = `${ownId()}:${recognition.ReconhecimentoID || recognition.CriadoEm}`;
 const animate = !animatedRecognitions.has(key);
 animatedRecognitions.add(key);
 const author = String(recognition.AtribuidoPor || '').split('@')[0];
 return `<section class="v-profile-highlight${animate?' is-new':''}" data-profile-recognition aria-label="Seu reconhecimento da semana"><span class="v-highlight-icon" aria-hidden="true"><span class="v-star-3d"><svg class="v-star-front" viewBox="0 0 64 64"><defs><linearGradient id="welcome-star-gold" x1="8" y1="4" x2="55" y2="59" gradientUnits="userSpaceOnUse"><stop stop-color="#fffefa"/><stop offset=".6" stop-color="#faf1dd"/><stop offset="1" stop-color="#eddbb8"/></linearGradient></defs><path d="m32 4 8 18 20 2-15 14 4 21-17-10-17 10 4-21L4 24l20-2Z" fill="url(#welcome-star-gold)" stroke="#bba170" stroke-width="2" stroke-linejoin="round"/></svg></span></span><div class="v-highlight-copy"><span class="v-highlight-label">Seu destaque da semana</span><strong>${esc(recognition.Categoria || 'Você fez a diferença')}</strong>${recognition.Motivo?`<p>${esc(recognition.Motivo)}</p>`:''}${author?`<small>Reconhecido por ${esc(author)}</small>`:''}</div></section>`;
}

function workspaceHero() {
 const me=list(data.employees).find(p=>String(p.FuncionarioID)===ownId());
 const first=String(me?.Nome || data.user?.Nome || data.user?.nome || '').trim().split(' ')[0];
 if(data.manager) return `${managerCommand()}<div class="w-sync house-sync"><span>${data.presenceError?'Não foi possível atualizar a presença':data.updatedAt?'Presença atualizada às '+time(data.updatedAt):'Aguardando presença'}</span><button class="btn btn-secondary" data-j-refresh>↻ Atualizar</button></div>${unitOverview()}`;
 return `<header class="v-workspace-hero"><div class="v-hero-copy"><div class="v-hero-top-row"><span class="eyebrow">GRUPO HOUSE 190 / ${data.manager?'GESTÃO':'MINHA JORNADA'}</span></div><h2>${data.manager?'O dia acontece com a sua equipe.':`${first?'Oi, '+esc(first)+'!':'Olá!'}`}</h2>${personalRecognition()}<div class="v-daily-quote"><span class="v-quote-marker" aria-hidden="true"></span><p class="v-quote-text" data-daily-quote>${esc(dailyMotivationalQuote())}</p></div><div class="v-hero-actions"><button class="btn btn-primary" data-view-target="${data.manager?'pending-center':'timeclock'}">${data.manager?'Resolver pendências':'Registrar meu ponto'} <span>↗</span></button><button class="btn btn-secondary" data-view-target="tasks">Minhas Tarefas</button></div></div><div class="v-hero-clock"><div class="v-clock-head"><span class="v-clock-live-dot"></span><small data-live-date></small></div><strong data-live-clock></strong><div class="v-clock-caption"><i></i> ${data.manager?'Organização para cada turno':'Um registro de cada vez'}</div></div></header><div class="v-workspace-toolbar"><div><span class="eyebrow">${data.manager?'ACOMPANHAMENTO DO DIA':'SUA ÁREA PESSOAL'}</span><h3>${data.manager?'Operação de hoje':'Hoje e próximos dias'}</h3></div>${unitSelect()}<div class="w-sync"><span>${!data.manager?'Seus registros, tarefas e folgas':data.presenceError?'Falha ao atualizar a presença':data.updatedAt?'Presença às '+time(data.updatedAt):'Aguardando presença'}</span><button class="btn btn-secondary" ${data.manager?'data-j-refresh':'data-view-target="notifications"'}>${data.manager?'↻ Atualizar':'Meus avisos ↗'}</button></div></div>${unitOverview()}`;
}
function journeyViewVisible(id) {
 const view = $(id);
 return typeof view?.classList?.contains !== 'function' || !view.classList.contains('view') || view.classList.contains('active');
}
function renderTeam() {
 if (!journeyViewVisible('#view-live-team')) return;
 const r=rows().filter(p=>(teamFilter==='todos'||(teamFilter==='atrasados'?delay(p)>0:p.status===teamFilter))&&`${p.Nome} ${p.Cargo} ${personUnit(p)}`.toLocaleLowerCase('pt-BR').includes(search.toLocaleLowerCase('pt-BR')));
 $('#journeyTeam').innerHTML=data.manager?`<div class="j-page-head"><div><span class="eyebrow">PESSOAS QUE FAZEM ACONTECER</span><h2>Equipe</h2><p>${rows().length} colaboradores</p></div>${unitSelect()}</div><label class="j-search">Buscar colaborador<input data-j-search type="search" placeholder="Nome, cargo ou unidade…" value="${esc(search)}"></label><div class="j-chips">${[['todos','Todos'],['atrasados','Atrasados'],...Object.entries(names)].map(([k,n])=>`<button data-j-filter="${k}" aria-pressed="${teamFilter===k}">${n}</button>`).join('')}</div><div class="v-layout-switch" aria-label="Formato da equipe">${['quadro','lista'].map(k=>`<button data-j-layout="${k}" aria-pressed="${teamLayout===k}">${k==='quadro'?'Quadro por situação':'Lista compacta'}</button>`).join('')}</div><div id="journeyTeamRows" class="j-team-list">${teamResults(r)}</div>`:'<p class="j-empty">A visualização da equipe está disponível para gestores.</p>';
}
function renderSchedule() {
 if (!journeyViewVisible('#view-shift-plan')) return;
 const today=dateKey();
 const own=String(data.user?.funcionarioId || data.user?.FuncionarioID || '');
 const allStores=stores();
 const allActiveEmployees=uniquePeople(list(data.employees)).filter(p=>active(p.Ativo));
 const selectedStore=allStores.find(s=>storeId(s)===unit);
 const selectedStoreName=selectedStore ? storeName(selectedStore).toLowerCase() : '';
 const employees=allActiveEmployees.filter(p=>{
  if(!data.manager && own && !unit && String(p.FuncionarioID)!==own) return false;
  if(!unit) return true;
  const pStoreId=String(p.LojaID || p.lojaId || '').trim();
  const pStoreName=String(p.NomeLoja || p.nomeLoja || '').trim().toLowerCase();
  return pStoreId===unit || (selectedStoreName && pStoreName===selectedStoreName);
 });

 const y=Number(anchor.slice(0,4));
 const m=Number(anchor.slice(5,7));
 const start=mode==='mês' ? `${anchor.slice(0,7)}-01` : mode==='semana' ? shiftDate(anchor,-((new Date(`${anchor}T12:00:00Z`).getUTCDay()+6)%7)) : anchor;
 const count=mode==='mês' ? new Date(y,m,0).getDate() : mode==='semana' ? 7 : 1;
 const rawPeriodLabel=mode==='mês'
  ? new Date(`${start}T12:00:00Z`).toLocaleDateString('pt-BR',{timeZone:'America/Bahia',month:'long',year:'numeric'})
  : `${dateLabel(start)} — ${dateLabel(shiftDate(start,count-1))}`;
 const periodLabel=rawPeriodLabel.charAt(0).toUpperCase() + rawPeriodLabel.slice(1);

 const storeBanner=allStores.length>0 ? `
  <div class="j-store-nav-wrapper" role="region" aria-label="Filtro de Escala por Loja">
   <div class="j-store-chips" role="tablist" aria-label="Filtrar escala por loja">
    <button type="button" class="j-store-chip ${!unit?'active':''}" data-j-unit-chip="" aria-pressed="${!unit}">
     <span>Todas as lojas</span>
     <span class="j-store-chip-badge">${allActiveEmployees.length}</span>
    </button>
    ${allStores.map(s=>{
      const sid=storeId(s);
      const sname=storeName(s) || 'Loja';
      const c=allActiveEmployees.filter(p=>(String(p.LojaID||p.lojaId||'').trim()===sid||(sname&&String(p.NomeLoja||p.nomeLoja||'').trim().toLowerCase()===sname.toLowerCase()))).length;
      return `<button type="button" class="j-store-chip ${unit===sid?'active':''}" data-j-unit-chip="${esc(sid)}" aria-pressed="${unit===sid}">
       <span>${esc(sname)}</span>
       <span class="j-store-chip-badge">${c}</span>
      </button>`;
    }).join('')}
   </div>
  </div>` : '';

 const storeSummary=selectedStore
  ? `<div class="j-cal-store-badge"><span>Loja: <strong>${esc(storeName(selectedStore))}</strong> (${employees.length} ${employees.length===1?'colaborador':'colaboradores'})</span><button type="button" class="btn btn-ghost btn-xs" data-j-unit-chip="">Ver todas as lojas</button></div>`
  : `<div class="j-cal-store-badge all"><span>Visualizando: <strong>Todas as lojas</strong> (${employees.length} colaboradores ativos)</span></div>`;

 let content='';
 if(!data.schedules){
  content='<p class="j-empty">Carregando jornadas…</p>';
 } else if(mode==='semana'){
  const cols=Array.from({length:7},(_,i)=>{
   const day=shiftDate(start,i);
   const dObj=new Date(`${day}T12:00:00Z`);
   const weekdayName=dObj.toLocaleDateString('pt-BR',{timeZone:'America/Bahia',weekday:'short'});
   const dayNum=dObj.toLocaleDateString('pt-BR',{timeZone:'America/Bahia',day:'2-digit',month:'2-digit'});
   const isToday=day===today;
   const shifts=employees.map(p=>({p,s:scheduleForDay(list(data.schedules),p.FuncionarioID,day)})).filter(({p,s})=>s&&workday(p,s,day,list(data.timeOff))).sort((a,b)=>String(a.s.HoraEntrada).localeCompare(String(b.s.HoraEntrada)));
   const workingIds=new Set(shifts.map(({p})=>String(p.FuncionarioID)));
   const offPeople=employees.filter(p=>!workingIds.has(String(p.FuncionarioID)));
   return `<article class="j-card j-cal-col ${isToday?'j-is-today':''}">
    <header class="j-cal-col-head">
     <div class="j-cal-col-date">
      <span class="j-cal-col-weekday">${esc(weekdayName)}</span>
      <strong class="j-cal-col-num">${esc(dayNum)}</strong>
     </div>
     ${isToday?'<span class="j-cal-today-pill">Hoje</span>':''}
     <span class="j-cal-headcount ${shifts.length?'has-staff':'empty'}">${shifts.length} ${shifts.length===1?'escalado':'escalados'}</span>
    </header>
    ${offPeople.length?`<div class="j-cal-off-strip"><span>De folga (${offPeople.length}):</span> ${esc(offPeople.map(p=>String(p.Nome||'').split(' ')[0]).join(', '))}</div>`:''}
    <div class="j-cal-shifts-container">
     ${shifts.map(({p,s})=>`
      <div class="j-shift j-cal-shift-item">
       <div class="j-shift-time-badge">${esc(s.HoraEntrada || '—')} — ${esc(s.HoraSaida || '—')}</div>
       <div class="j-shift-main">
        ${avatar(p)}
        <div class="j-shift-details">
         <strong>${esc(p.Nome)}</strong>
         <small>${esc(personUnit(p))}${p.Cargo?' · '+esc(p.Cargo):''}</small>
         ${active(s.HorarioFlexivelDoisTurnos)?`<small class="j-shift-sub">2 turnos · intervalo ${esc(s.HoraSaidaIntervalo)} — ${esc(s.HoraRetornoIntervalo)}</small>`:''}
        </div>
       </div>
      </div>
     `).join('')||'<div class="j-cal-col-empty"><span>Sem escala</span></div>'}
    </div>
   </article>`;
  }).join('');
  content=`<div class="j-cal-week-wrapper"><div class="j-cal-week-grid">${cols}</div></div>`;
 } else if(mode==='mês'){
  const firstDow=(new Date(`${start}T12:00:00Z`).getUTCDay()+6)%7;
  const padLeading=Array.from({length:firstDow},()=>`<div class="j-cal-month-cell j-cal-pad" aria-hidden="true"></div>`).join('');
  const daysCells=Array.from({length:count},(_,i)=>{
   const day=shiftDate(start,i);
   const dayNum=i+1;
   const isToday=day===today;
   const shifts=employees.map(p=>({p,s:scheduleForDay(list(data.schedules),p.FuncionarioID,day)})).filter(({p,s})=>s&&workday(p,s,day,list(data.timeOff))).sort((a,b)=>String(a.s.HoraEntrada).localeCompare(String(b.s.HoraEntrada)));
   return `<article class="j-card j-cal-month-cell ${isToday?'j-is-today':''}" data-j-cal-day="${day}" tabindex="0" role="button" aria-label="${dayNum} de ${periodLabel}: ${shifts.length} escalados">
    <div class="j-cal-month-cell-header">
     <strong class="j-cal-day-num ${isToday?'is-today':''}">${dayNum}</strong>
     ${shifts.length?`<span class="j-cal-badge-count ${shifts.length>3?'high':''}">${shifts.length}</span>`:'<span class="j-cal-badge-off">folga</span>'}
    </div>
    <div class="j-cal-month-cell-body">
     ${shifts.slice(0,3).map(({p,s})=>`
      <div class="j-shift j-cal-mini-chip" title="${esc(p.Nome)}: ${esc(s.HoraEntrada)} — ${esc(s.HoraSaida)}">
       <i class="j-chip-dot" style="background:${colors[p.status] || '#71cbb0'}"></i>
       <span class="j-chip-name"><strong>${esc(p.Nome.split(' ')[0])}</strong></span>
       <time class="j-chip-time">${esc((s.HoraEntrada || '').slice(0,5))}</time>
      </div>
     `).join('')}
     ${shifts.length>3?`<span class="j-cal-more-chip">+${shifts.length-3} mais</span>`:''}
    </div>
   </article>`;
  }).join('');
  const totalCells=firstDow+count;
  const trailing=(7-(totalCells%7))%7;
  const padTrailing=Array.from({length:trailing},()=>`<div class="j-cal-month-cell j-cal-pad" aria-hidden="true"></div>`).join('');
  content=`<div class="j-cal-month-wrapper"><div class="j-cal-month-weekdays-bar"><div>Seg</div><div>Ter</div><div>Qua</div><div>Qui</div><div>Sex</div><div>Sáb</div><div>Dom</div></div><div class="j-cal-month-grid">${padLeading}${daysCells}${padTrailing}</div></div>`;
 } else {
  const day=start;
  const isToday=day===today;
  const dObj=new Date(`${day}T12:00:00Z`);
  const shifts=employees.map(p=>({p,s:scheduleForDay(list(data.schedules),p.FuncionarioID,day)})).filter(({p,s})=>s&&workday(p,s,day,list(data.timeOff))).sort((a,b)=>String(a.s.HoraEntrada).localeCompare(String(b.s.HoraEntrada)));
  const workingIds=new Set(shifts.map(({p})=>String(p.FuncionarioID)));
  const offPeople=employees.filter(p=>!workingIds.has(String(p.FuncionarioID)));
  content=`<div class="j-cal-day-container">
   <div class="j-cal-day-banner">
    <div>
     <span class="eyebrow">${isToday?'HOJE · ':''}${esc(dObj.toLocaleDateString('pt-BR',{timeZone:'America/Bahia',weekday:'long'}))}</span>
     <h3>${esc(dObj.toLocaleDateString('pt-BR',{timeZone:'America/Bahia',day:'2-digit',month:'long',year:'numeric'}))}</h3>
    </div>
    <span class="j-cal-headcount ${shifts.length?'has-staff':'empty'}">${shifts.length} ${shifts.length===1?'colaborador escalado':'colaboradores escalados'}</span>
   </div>
   ${offPeople.length?`<div class="j-cal-off-strip"><span>De folga 5x2 (${offPeople.length}):</span> ${esc(offPeople.map(p=>p.Nome).join(', '))}</div>`:''}
   <div class="j-cal-day-list">
    ${shifts.map(({p,s})=>`
     <article class="j-card j-cal-day-card ${isToday?'j-is-today':''}">
      <div class="j-shift j-shift-day-view">
       <time>${esc(s.HoraEntrada || '—')} — ${esc(s.HoraSaida || '—')}</time>
       ${avatar(p)}
       <div class="j-shift-meta">
        <strong>${esc(p.Nome)}</strong>
        <small>${esc(personUnit(p))}${p.Cargo?' · '+esc(p.Cargo):''}</small>
        ${active(s.HorarioFlexivelDoisTurnos)?`<small class="j-shift-sub">Dois turnos · pausa ${esc(s.HoraSaidaIntervalo)} — ${esc(s.HoraRetornoIntervalo)}</small>`:''}
       </div>
      </div>
     </article>
    `).join('')||'<article class="j-card"><p class="j-empty">Sem jornada prevista nesta data.</p></article>'}
   </div>
  </div>`;
 }

 $('#journeySchedule').innerHTML=`<div class="j-page-head"><div><span class="eyebrow">ESCALA 5X2</span><h2>Escala <span class="scale-5x2-pill">5x2</span></h2><p>2 folgas fixas semanais com ajuste provisório e jornadas individuais</p></div><div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">${data.manager?`<button type="button" class="btn btn-secondary" data-j-provisional-swap>⇄ Ajuste provisório 5x2</button>`:''}${unitSelect()}</div></div>${storeBanner}${storeSummary}<div class="j-cal-controls-bar"><div class="j-chips" role="tablist" aria-label="Modo de visualização">${['dia','semana','mês'].map(k=>`<button type="button" data-j-mode="${k}" aria-pressed="${mode===k}">${k}</button>`).join('')}</div><div class="w-date-nav"><button type="button" class="btn btn-secondary" data-j-period="-1" aria-label="Período anterior">←</button><button type="button" class="btn btn-ghost" data-j-period="today">Hoje</button><strong>${esc(periodLabel)}</strong><button type="button" class="btn btn-secondary" data-j-period="1" aria-label="Próximo período">→</button></div></div><div class="j-schedule-grid">${content}</div><button class="btn btn-secondary" data-view-target="calendar">Consultar e gerenciar folgas →</button>`;
}

let journeyDirty = false;
function render(force = false) {
 const dashView = $('#view-dashboard');
 const isDashActive = typeof dashView?.classList?.contains === 'function'
   ? (!dashView.classList.contains('view') || dashView.classList.contains('active'))
   : true;
 if ($('#journeyHome') && (isDashActive || force)) {
   journeyDirty = false;
   $('#journeyHome').innerHTML=`${workspaceHero()}${data.manager?operation():personal()}`;
   dashView?.classList.toggle('j-unit-filtered',!!unit);
   $('#journeyHome').classList.toggle('v-personal-home',!data.manager);
 } else if ($('#journeyHome')) {
   journeyDirty = true;
 }
 renderTeam();
 renderSchedule();
 tick();
 if(typeof window.warmClockLocation_==='function'){if(typeof window.requestIdleCallback==='function'){window.requestIdleCallback(()=>window.warmClockLocation_(),{timeout:3000});}else{setTimeout(()=>window.warmClockLocation_(),800);}}
}
let renderedDay = dateKey();
function tick(){const now=new Date();const today=dateKey(now);if(today!==renderedDay){renderedDay=today;render();return;}document.querySelectorAll('[data-live-clock]').forEach(e=>e.textContent=now.toLocaleTimeString('pt-BR',{timeZone:'America/Bahia',hour:'2-digit',minute:'2-digit',second:'2-digit'}));document.querySelectorAll('[data-live-date]').forEach(e=>e.textContent=now.toLocaleDateString('pt-BR',{timeZone:'America/Bahia',weekday:'long',day:'2-digit',month:'short',year:'numeric'}));}
window.addEventListener('house-journey',e=>{const next=e.detail || {};if(String(next.user?.email || next.user?.Email || '')!==String(data.user?.email || data.user?.Email || '')){unit='';search='';teamFilter='todos';}data=next;if(unit && !stores().some(s=>storeId(s)===unit))unit='';render()});
window.addEventListener('gestao-dashboard-active', () => { if (journeyDirty) render(true); });
window.addEventListener('gestao-view-change', e => { const v = e.detail?.view; if (v === 'shift-plan' || v === 'live-team') { renderSchedule(); renderTeam(); } });
window.addEventListener('cozinha-tasks-updated', () => render());
document.addEventListener('change',e=>{if(e.target.matches('[data-j-unit]')){unit=e.target.value;render();}});
document.addEventListener('input',e=>{if(e.target.matches('[data-j-search]')){search=e.target.value;const r=rows().filter(p=>(teamFilter==='todos'||(teamFilter==='atrasados'?delay(p)>0:p.status===teamFilter))&&`${p.Nome} ${p.Cargo} ${personUnit(p)}`.toLocaleLowerCase('pt-BR').includes(search.toLocaleLowerCase('pt-BR')));$('#journeyTeamRows').innerHTML=teamResults(r);}});
document.addEventListener('pointerdown',e=>{const punch=e.target.closest('[data-j-punch]');if(punch && typeof window.warmClockLocation_==='function'){window.warmClockLocation_();}},{passive:true});
document.addEventListener('click',e=>{
  const leaveEye=e.target.closest('[data-j-leave-balance-info]');
  if(leaveEye){
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const empId=leaveEye.dataset.jLeaveBalanceInfo||ownId();
    if(typeof window.openLeaveBalanceDetailsDialog==='function'){
      window.openLeaveBalanceDetailsDialog(empId);
    }
    return;
  }
  const ackNotice=e.target.closest('[data-j-ack-notice]');
  if(ackNotice){
    const id=ackNotice.dataset.jAckNotice;
    if(typeof window.acknowledgeCurrentNotice_==='function'){
      window.acknowledgeCurrentNotice_(id, ackNotice);
    }
    return;
  }
  const noticeReads=e.target.closest('[data-j-notice-reads]');
  if(noticeReads){
    const id=noticeReads.dataset.jNoticeReads;
    if(typeof window.openNoticeReadingsDialog==='function'){
      window.openNoticeReadingsDialog(id);
    }
    return;
  }
  const delNotice=e.target.closest('[data-j-delete-notice]');
  if(delNotice){
    const id=delNotice.dataset.jDeleteNotice;
    if(typeof window.deleteNotice_==='function'){
      window.deleteNotice_(id);
    }
    return;
  }
  const newNotice=e.target.closest('[data-j-new-notice]');
  if(newNotice){
    if(typeof window.openNewAnnouncementDialog==='function'){
      window.openNewAnnouncementDialog();
    }
    return;
  }
  if(e.target.closest('[data-j-provisional-swap]')){window.openProvisionalFixedSwapDialog_?.();return;}
  if(e.target.closest('[data-j-manage-recognitions]')){window.openRecognitionPanel_?.();return;}
  const notifyRec=e.target.closest('[data-j-notify-recognition]');
  if(notifyRec) window.notifyEmployeeRecognition_?.(notifyRec.dataset.jNotifyRecognition);
  const delRec=e.target.closest('[data-j-delete-recognition]');
  if(delRec){
    const id=delRec.dataset.jDeleteRecognition;
    if(typeof window.deleteRecognition_==='function'){
      window.deleteRecognition_(id);
    }
    return;
  }
  const newRec=e.target.closest('[data-j-new-recognition]');
  if(newRec){
    if(typeof window.openRecognizeEmployeeDialog==='function'){
      window.openRecognizeEmployeeDialog();
    }
    return;
  }
  const medBtn=e.target.closest('[data-j-medical-leave]');
  if(medBtn){
    if(typeof window.openMedicalCertificateDialog==='function'){
      window.openMedicalCertificateDialog();
    } else {
      document.querySelector('[data-view-target="documents"]')?.click();
      setTimeout(()=>{window.openMedicalCertificateDialog?.();}, 300);
    }
    return;
  }
  const punch=e.target.closest('[data-j-punch]');
  if(punch){if(punch.dataset.busy==='true')return;punch.dataset.busy='true';setTimeout(()=>{punch.dataset.busy='';},2500);const action=punch.dataset.jPunch||'';if(typeof window.punchClock==='function'){window.punchClock(action);}else{document.querySelector('[data-view-target="timeclock"]')?.click();}return;}
  const unitChip=e.target.closest('[data-j-unit-chip]');
  if(unitChip){unit=unitChip.dataset.jUnitChip||'';render();return;}
  const calDay=e.target.closest('[data-j-cal-day]');
  if(calDay && mode==='mês'){anchor=calDay.dataset.jCalDay;mode='dia';renderSchedule();return;}
  const jump=e.target.closest('[data-jump-team]');if(jump){teamFilter=jump.dataset.jumpTeam;renderTeam();}
  const layout=e.target.closest('[data-j-layout]'),unitCard=e.target.closest('[data-j-unit-card]');if(layout){teamLayout=layout.dataset.jLayout;renderTeam();}if(unitCard){unit=unit===unitCard.dataset.jUnitCard?'':unitCard.dataset.jUnitCard;render();}
  const period=e.target.closest('[data-j-period]'),team=e.target.closest('[data-j-open-team]');if(period){const n=period.dataset.jPeriod;if(n==='today')anchor=dateKey();else if(mode==='mês'){const d=new Date(anchor.slice(0,7)+'-01T12:00:00Z');d.setUTCMonth(d.getUTCMonth()+Number(n));anchor=d.toISOString().slice(0,10);}else anchor=shiftDate(anchor,Number(n)*(mode==='semana'?7:1));renderSchedule();}
  if(team){teamFilter=team.dataset.jOpenTeam;renderTeam();window.dispatchEvent(new CustomEvent('jornada-team-open'));}
  const f=e.target.closest('[data-j-filter]'),m=e.target.closest('[data-j-mode]');if(f){teamFilter=f.dataset.jFilter;renderTeam();}if(m){mode=m.dataset.jMode;renderSchedule();}
});
setInterval(()=>{if(!document.hidden)tick();},1000);
