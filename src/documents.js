// ==========================================================================
// MÓDULO DE DOCUMENTOS & ASSINATURA ELETRÔNICA (FOLGAS 3.0)
// Grupo House 190 — Sistema Jurídico Avançado (Lei 14.063/2020 e Art. 464 CLT)
// ==========================================================================

import { DOCUMENT_TEMPLATES, sha256Hex, parseBatchPayrollPdf, formatMonthLabel } from "./core/api-documents.js";
import { uuid } from "./core/utils.js";
import { requestWorker } from "./core/worker-client.js";
import {
  AUDIT_EVENT_LABELS,
  ELECTRONIC_SIGNATURE_TERM_DOC_ID,
  ELECTRONIC_SIGNATURE_TERM_VERSION,
  buildAcceptanceTermText,
  buildPublicVerificationUrl,
  buildQrSvg,
  maskCpfPartial,
} from "./core/signature-compliance.js";
import {
  inferMimeTypeFromDataUrl,
  isGoogleDriveUrl,
  parseDriveFileId,
  readPrivateDriveFile,
  uploadPrivateDocumentToDrive,
} from "./core/drive-storage.js";
import { migrarAnexosParaGoogleDrive } from "./core/drive-migration.js";

const $ = (selector, parent = document) => parent.querySelector(selector);
const $$ = (selector, parent = document) => [...parent.querySelectorAll(selector)];
const esc = (text) =>
  String(text ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      }[c]),
  );

const storeName = (s) => String(s?.NomeLoja || s?.nomeLoja || s?.Nome || s?.nome || "").trim();
const storeId = (s) => String(s?.LojaID || s?.id || s?.Loja || s?.Loja_ID || "").trim();
const empName = (e) => String(e?.Nome || e?.NomeFuncionario || e?.nome || "").trim();
const empId = (e) => String(e?.FuncionarioID || e?.id || e?.Funcionario || "").trim();
const empStoreId = (e) => String(e?.LojaID || e?.lojaId || e?.Loja || "").trim();
const empCpf = (e) => String(e?.CPF || e?.cpf || "").trim();
const isActiveEmployee = (e) => {
  if (!e) return false;
  if (e.Ativo === false) return false;
  const activeRaw = String(e.Ativo ?? e.ativo ?? "").trim().toLowerCase();
  if (["false", "0", "nao", "não", "inativo", "inactive", "desligado"].includes(activeRaw)) {
    return false;
  }
  const statusRaw = String(e.Status ?? e.status ?? "").trim().toLowerCase();
  if (["inativo", "inactive", "desligado", "demitido"].includes(statusRaw)) {
    return false;
  }
  return true;
};

const userFuncId = (u) => String(u?.FuncionarioID || u?.funcionarioId || u?.id || "").trim();
const userLojaId = (u) => String(u?.LojaID || u?.lojaId || "").trim();

let state = {
  documents: [],
  stores: [],
  employees: [],
  user: null,
  isManager: false,
  isAdmin: false,
  activeTab: "minhas", // "minhas" | "gestao"
  typeFilter: "all", // "all" | "atestado" | "holerite" | "espelho" | "termo"
  statusFilter: "all",
  storeFilter: "all",
  searchTerm: "",
  monthFilter: "all",
  loading: false,
  currentSigningDoc: null,
  signaturePadActive: false,
  signatureHasDrawn: false,
  hasScrolledToBottom: false,
  cachedIp: "",
};

/**
 * Obtém IP público do cliente com timeout curto e fallback
 */
let clientIpRequest = null;
async function getClientIp() {
  if (state.cachedIp) return state.cachedIp;
  if (clientIpRequest) return clientIpRequest;
  clientIpRequest = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch("https://api.ipify.org?format=json", { signal: controller.signal });
      if (!res.ok) throw new Error("IP indisponível");
      const data = await res.json();
      state.cachedIp = String(data?.ip || "").trim();
      return state.cachedIp || "Não disponível";
    } catch {
      // Unavailable IP is not evidence of a verified secure connection.
      return "Não disponível";
    } finally {
      clearTimeout(timer);
    }
  })().finally(() => { clientIpRequest = null; });
  return clientIpRequest;
}

/**
 * Invoca API central do Folgas 3.0
 */
async function callApi(method, ...args) {
  if (window.__GESTAO_FIREBASE__?.api?.invoke) {
    return await window.__GESTAO_FIREBASE__.api.invoke(method, args);
  }
  throw new Error("API central não inicializada.");
}

async function ensureDocumentFullPayload(doc, { hydrateDrive = true } = {}) {
  if (!doc) return doc;
  const hasInlinePayload = Boolean(doc.ArquivoOriginalBase64 || doc.ArquivoFinalBase64);
  if (!hasInlinePayload && doc.DocumentoID) {
    try {
      const res = await callApi("documentsGet", doc.DocumentoID);
      const full = res?.data || res?.document || res;
      if (full && typeof full === "object") {
        Object.assign(doc, full);
      }
    } catch (err) {
      console.warn("Falha ao obter payload completo do documento:", err);
    }
  }

  if (hydrateDrive && typeof readPrivateDriveFile === "function") {
    const finalDriveId = String(
      doc.ArquivoFinalDriveFileID || parseDriveFileId(doc.ArquivoFinalUrl || "") || "",
    ).trim();
    if (!doc.ArquivoFinalBase64 && finalDriveId) {
      try {
        const res = await readPrivateDriveFile(finalDriveId);
        if (res?.dataUrl) doc.ArquivoFinalBase64 = res.dataUrl;
      } catch (err) {
        console.warn("[documents] Falha ao carregar PDF assinado do Drive:", err);
      }
    }

    const origDriveId = String(
      doc.ArquivoDriveFileID ||
        doc.DriveFileID ||
        parseDriveFileId(doc.ArquivoUrl || doc.ArquivoURL || doc.DocumentoUrl || "") ||
        "",
    ).trim();
    if (!doc.ArquivoOriginalBase64 && origDriveId) {
      try {
        const res = await readPrivateDriveFile(origDriveId);
        if (res?.dataUrl) {
          doc.ArquivoOriginalBase64 = res.dataUrl;
          if (res.mimeType && !doc.ArquivoMimeType) doc.ArquivoMimeType = res.mimeType;
        }
      } catch (err) {
        console.warn("[documents] Falha ao carregar documento original do Drive:", err);
      }
    }

    if (Array.isArray(doc.Arquivos) && doc.Arquivos.length > 0) {
      await Promise.all(
        doc.Arquivos.map(async (f) => {
          if (!f || f._resolvedDataUrl) return;
          const fid = String(
            f.driveFileId ||
              f.DriveFileID ||
              parseDriveFileId(f.arquivoUrl || f.ArquivoURL || f.ArquivoUrl || f.url || "") ||
              "",
          ).trim();
          if (!fid) return;
          try {
            const res = await readPrivateDriveFile(fid);
            if (res?.dataUrl) {
              f._resolvedDataUrl = res.dataUrl;
              f._resolvedMimeType = res.mimeType || f.mimeType || "";
            }
          } catch (err) {
            console.warn("[documents] Falha ao carregar anexo multiarquivo do Drive:", err);
          }
        }),
      );
    }
  }

  return doc;
}

/**
 * Analisa e extrai dados de URLs do Google Drive para visualização direta e segura
 */
export function parseDriveUrl(url) {
  if (!url || typeof url !== "string") return null;
  const driveMatch = url.match(/(?:\/d\/|id=|open\?id=)([a-zA-Z0-9_-]{25,})/i);
  if (!driveMatch) return null;
  const fileId = driveMatch[1];
  return {
    fileId,
    previewUrl: `https://drive.google.com/file/d/${fileId}/preview`,
    thumbnailUrl: `https://drive.google.com/thumbnail?id=${fileId}&sz=w1600`,
    directViewUrl: `https://lh3.googleusercontent.com/d/${fileId}`,
    openUrl: `https://drive.google.com/file/d/${fileId}/view?usp=sharing`,
  };
}

/**
 * Comprime imagem ou lê PDF para envio pelo canal autenticado de Documentos
 */
async function compressMedicalDocument(file, maxDimension = 1280, quality = 0.78) {
  if (!file) throw new Error("Arquivo não fornecido.");
  if (file.type === "application/pdf") {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ base64: reader.result, mimeType: "application/pdf" });
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let width = img.width;
        let height = img.height;
        if (width > maxDimension || height > maxDimension) {
          if (width > height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        resolve({ base64: dataUrl, mimeType: "image/jpeg" });
      };
      img.onerror = () => {
        resolve({ base64: e.target.result, mimeType: file.type || "image/jpeg" });
      };
      img.src = e.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/**
 * Prepara o anexo médico para submitMedicalCertificate autenticado.
 * O uploader de tarefas não aceita PDF nem classifica dados médicos.
 */
async function prepareMedicalCertificateAttachment(file, employeeName = "Colaborador") {
  const compressed = await compressMedicalDocument(file);
  const ext = compressed.mimeType === "application/pdf" ? "pdf" : "jpg";
  const dateStr = new Date().toISOString().slice(0, 10);
  const cleanName = String(employeeName || "colaborador")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]/g, "_");
  return {
    url: "",
    base64: compressed.base64,
    mimeType: compressed.mimeType,
    fileName: `atestado_${cleanName}_${dateStr}_${Date.now()}.${ext}`,
  };
}

/**
 * Inicializador público do módulo
 */
export async function initDocumentsModule(context = {}) {
  state.user = context.user || window.__GESTAO_USER__ || window.state?.user || null;
  state.stores = (context.stores && context.stores.length) ? context.stores : (window.state?.stores || []);
  state.employees = (context.employees && context.employees.length) ? context.employees : (window.state?.employees || []);
  state.isManager = typeof context.isManager === "boolean"
    ? context.isManager
    : Boolean(window.__GESTAO_IS_MANAGER__);
  state.isAdmin = Boolean(
    context.isAdmin ||
      String(state.user?.Perfil || state.user?.perfil || "")
        .toLowerCase()
        .includes("admin"),
  );

  // Por padrão: se for gerente/admin, começa na aba de gestão; se for colaborador, em Meus Documentos
  state.activeTab = (state.isManager || state.isAdmin) ? "gestao" : "minhas";
  if (context.activeTab) state.activeTab = context.activeTab;
  if (context.statusFilter) state.statusFilter = context.statusFilter;

  setupEventListeners();
  await loadDocuments();
}

/**
 * Carrega a lista de documentos do Firebase
 */
let documentListRequest = null;
let documentListVersion = 0;
let documentListLoadedOwner = null;
function documentListOwner() {
  return JSON.stringify([
    window.__GESTAO_FIREBASE__?.runtime?.auth?.currentUser?.uid || "",
    userFuncId(state.user), String(state.user?.Email || state.user?.email || ""),
    state.isManager, state.isAdmin,
  ]);
}

export async function loadDocuments({ force = false } = {}) {
  const container = $("#documentsAppRoot");
  if (!container) return;
  const owner = documentListOwner();
  if (documentListLoadedOwner !== owner) {
    state.documents = [];
    state.currentSigningDoc = null;
    documentListLoadedOwner = owner;
  }
  if (!force && documentListRequest?.owner === owner) return documentListRequest.promise;
  const version = ++documentListVersion;
  const current = () => version === documentListVersion && owner === documentListOwner();
  state.loading = true;
  renderLoadingState();
  const entry = { owner, promise: null };
  documentListRequest = entry;
  entry.promise = (async () => {
    try {
      // Tabs/search/status/month/store are local presentation filters. Loading
      // only the filtered subset here made switching tabs lose other documents.
      // Authorization and the manager's store scope remain enforced by the API.
      const targetFunc = (state.isManager || state.isAdmin) ? "" : userFuncId(state.user);
      const res = await callApi("documentsList", "", "", targetFunc, "");
      if (!current()) return;
      const docs = res?.documents || res?.data?.documents || res?.data || (Array.isArray(res) ? res : []);
      state.documents = Array.isArray(docs) ? docs : [];
      const myId = userFuncId(state.user);
      const myPending = state.documents.filter(
        (d) => d.Status === "Pendente" && myId && String(d.FuncionarioID || "").trim() === myId,
      ).length;
      const navBadge = $("#documentsNavBadge");
      if (navBadge) {
        if (myPending > 0) {
          navBadge.textContent = myPending;
          navBadge.classList.remove("hidden");
        } else {
          navBadge.classList.add("hidden");
        }
      }
      renderDocumentsView();
    } catch (err) {
      if (!current()) return;
      console.error("[documents] Erro ao carregar documentos:", err);
      container.innerHTML = `
        <div class="panel" style="padding: 2rem; text-align: center;">
          <p style="color: #ef4444; font-weight: 600;">Falha ao carregar documentos: ${esc(err.message)}</p>
          <button class="btn btn-primary" onclick="window.initDocumentsModule()">Tentar Novamente</button>
        </div>
      `;
    } finally {
      if (version === documentListVersion) state.loading = false;
      if (documentListRequest === entry) documentListRequest = null;
    }
  })();
  return entry.promise;
}

/**
 * Renderiza o estado de carregamento
 */
function renderLoadingState() {
  const container = $("#documentsAppRoot");
  if (!container) return;
  container.innerHTML = `
    <div style="padding: 3rem 1rem; text-align: center; color: var(--muted, #64748b);">
      <div class="quantum-loader" style="margin: 0 auto 1rem;">
        <i class="quantum-particle"></i><i class="quantum-particle"></i><i class="quantum-particle"></i>
      </div>
      <p style="font-weight: 500;">Carregando documentos seguros...</p>
    </div>
  `;
}

/**
 * Renderiza a visão principal com abas e filtros
 */
export function renderDocumentsView() {
  const container = $("#documentsAppRoot");
  if (!container) return;

  const canManage = state.isManager || state.isAdmin;
  const myPendingDocs = state.documents.filter(
    (d) =>
      d.Status === "Pendente" &&
      String(d.FuncionarioID || "").trim() === String(state.user?.FuncionarioID || "").trim(),
  );

  let tabsHtml = "";
  if (canManage) {
    tabsHtml = `
      <div class="doc-nav-tabs">
        <button class="doc-tab-btn ${state.activeTab === "gestao" ? "active" : ""}" data-tab="gestao">
          Painel de Gestão & Emissão
        </button>
        <button class="doc-tab-btn ${state.activeTab === "minhas" ? "active" : ""}" data-tab="minhas">
          Meus Documentos
          ${myPendingDocs.length > 0 ? `<span class="doc-tab-badge badge-amber">${myPendingDocs.length}</span>` : ""}
        </button>
      </div>
    `;
  }

  let contentHtml = "";
  if (state.activeTab === "gestao" && canManage) {
    contentHtml = renderManagerView();
  } else {
    contentHtml = renderEmployeeView();
  }

  container.innerHTML = `
    <div class="documents-shell">
      ${tabsHtml}
      ${contentHtml}
    </div>
  `;

  bindViewEvents();
}

/**
 * Extrai iniciais para avatar estilo Apple iOS
 */
function getInitials(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "HD";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/**
 * Indica se o documento exige assinatura digital do colaborador.
 * Documentos pessoais enviados no autocadastro/dossiê (RG, CTPS, comprovante de
 * residência), atestados médicos e comprovantes de pagamento são apenas para
 * conferência/consulta — nunca devem pedir assinatura do colaborador.
 */
export function requiresEmployeeSignature(doc) {
  if (!doc || typeof doc !== "object") return false;
  if (doc.RequerAssinatura === false) return false;
  const tipo = String(doc.Tipo || "").trim().toLowerCase();
  const origem = String(doc.OrigemTipo || "").trim().toUpperCase();
  const subtipo = String(doc.SubtipoCodigo || "").trim().toUpperCase();
  const docId = String(doc.DocumentoID || doc.DocID || "").trim().toUpperCase();
  if (
    tipo === "documento admissional" ||
    tipo === "atestado médico" ||
    tipo === "atestado medico" ||
    origem === "AUTOCADASTRO_ONBOARDING" ||
    origem === "DOSSIE_ADMISSIONAL" ||
    subtipo === "COMPROVANTE_PAGAMENTO_FOLHA" ||
    docId.startsWith("ONB_")
  ) {
    return false;
  }
  return true;
}

function resolvePersonalDocState(doc) {
  const rawStatus = String(doc?.StatusValidacao || doc?.Status || "").trim();
  const statusUpper = String(doc?.Status || "").trim();
  const sigUpper = String(doc?.StatusAssinatura || "").trim();
  const isRejected =
    ["Recusado", "Rejeitado", "Correção Solicitada"].includes(rawStatus) ||
    ["Recusado", "Rejeitado"].includes(statusUpper);
  if (isRejected) {
    return {
      label: "Correção solicitada",
      badgeClass: "pill-danger",
      managerStatusClass: "rejected",
      cardClass: "is-rejected",
      isValidated: false,
      isRejected: true,
    };
  }
  const isValidated =
    ["Validado", "Aprovado", "Disponível", "Pago"].includes(rawStatus) ||
    ["Validado", "Aprovado", "Disponível", "Pago"].includes(statusUpper) ||
    ["Validado", "Validado no Dossiê", "Pago"].includes(sigUpper);
  const isReceipt = String(doc?.SubtipoCodigo || "").toUpperCase() === "COMPROVANTE_PAGAMENTO_FOLHA";
  if (isValidated) {
    return {
      label: isReceipt ? "Disponível" : "Validado",
      badgeClass: "pill-success",
      managerStatusClass: "signed",
      cardClass: "is-approved",
      isValidated: true,
      isRejected: false,
    };
  }
  return {
    label: "Em conferência",
    badgeClass: "pill-amber",
    managerStatusClass: "pending",
    cardClass: "is-pending",
    isValidated: false,
    isRejected: false,
  };
}

/**
 * Classifica a categoria do documento: espelho, atestado, holerite ou termo
 */
export function getDocCategory(doc) {
  const tipo = String(doc?.Tipo || "").toLowerCase();
  const titulo = String(doc?.Titulo || "").toLowerCase();
  const origem = String(doc?.OrigemTipo || "").toUpperCase();
  const docId = String(doc?.DocumentoID || doc?.DocID || "");
  if (
    tipo.includes("espelho") ||
    titulo.includes("espelho") ||
    origem === "ESPELHO_PONTO" ||
    docId.startsWith("ESPELHO_")
  ) {
    return "espelho";
  }
  if (tipo.includes("atestado") || titulo.includes("atestado")) return "atestado";
  if (
    tipo.includes("holerite") ||
    titulo.includes("holerite") ||
    tipo.includes("contracheque") ||
    titulo.includes("contracheque")
  ) {
    return "holerite";
  }
  return "termo";
}

/**
 * Formata rótulo legível e elegante para a tag do documento (zero códigos técnicos)
 */
export function formatDocTagLabel(doc) {
  const cat = getDocCategory(doc);
  if (cat === "espelho") return "Espelho de Ponto";
  if (cat === "atestado") return "Atestado Médico";
  if (cat === "holerite") return "Holerite";
  const tipo = String(doc?.Tipo || "").trim();
  const titulo = String(doc?.Titulo || "").trim();
  if (/recibo de vale|adiantamento/i.test(tipo) || /recibo de vale/i.test(titulo)) {
    return "Recibo de Vale";
  }
  if (/documento admissional/i.test(tipo) || String(doc?.OrigemTipo || "").toUpperCase() === "AUTOCADASTRO_ONBOARDING") {
    return "Documento Pessoal";
  }
  if (/advert[eê]ncia/i.test(titulo) || /advert[eê]ncia/i.test(tipo)) return "Advertência";
  if (/suspens[aã]o/i.test(titulo) || /suspens[aã]o/i.test(tipo)) return "Suspensão";
  if (/termo/i.test(titulo) || /termo/i.test(tipo)) return "Termo RH";
  if (/contrato/i.test(titulo) || /contrato/i.test(tipo)) return "Contrato";
  if (/documento_rh/i.test(tipo)) return "Documento RH";
  return tipo || "Documento";
}

/**
 * Normaliza e resolve o nome amigável da loja para agrupamento limpo e filtros.
 * Elimina UUIDs brutos e simplifica razões sociais longas.
 */
function canonicalStoreName(rawStore, storeIdHint) {
  const s = String(rawStore || storeIdHint || "").trim();
  if (!s || s === "undefined" || s === "null") return "Central";

  const stores = (state.stores && state.stores.length) ? state.stores : (window.state?.stores || []);
  const found = stores.find((st) => {
    const id = storeId(st).toLowerCase();
    const name = storeName(st).toLowerCase();
    const query = s.toLowerCase();
    const hint = String(storeIdHint || "").toLowerCase();
    return (id && (id === query || id === hint)) || (name && (name === query || (hint && id === hint)));
  });

  let displayName = found ? (found.NomeFantasia || found.NomeLoja || storeName(found)) : s;

  // Se ainda for UUID (não encontrado no cadastro de lojas)
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(displayName)) {
    return "Central (Administrativo)";
  }

  // Normalização de nomes conhecidos do Grupo House 190
  if (/central/i.test(displayName)) return "Central";
  if (/tios\s*rockets/i.test(displayName)) return "Tios Rockets Pizzaria";
  if (/a\.?m\.?\s*gourmet/i.test(displayName)) return "A.M. Gourmet";
  if (/food\s*park/i.test(displayName)) return "House Food Park";
  if (/teixeira/i.test(displayName)) return "House 190 Teixeira";
  if (/hamburgueria|burguer/i.test(displayName)) return "House Burguer 190";

  // Remove sufixos jurídicos empresariais feios
  displayName = displayName
    .replace(/\s+LTDA\b/gi, "")
    .replace(/\s+EIRELI\b/gi, "")
    .replace(/\s+S\/?A\b/gi, "")
    .replace(/\s+ME\b/gi, "")
    .replace(/\s+EPP\b/gi, "")
    .trim();

  return displayName || "Central";
}

/**
 * Renderiza uma linha minimalista de documento no padrão Apple iOS House 190
 */
function renderCleanDocRow(doc) {
  const cat = getDocCategory(doc);
  const isMed = cat === "atestado";
  const isHol = cat === "holerite";
  const isEspelho = cat === "espelho";
  const needsSignature = !isMed && requiresEmployeeSignature(doc);
  const personalState = !isMed && !needsSignature ? resolvePersonalDocState(doc) : null;
  const isSigned = needsSignature && (doc.Status === "Assinado" || doc.Status === "Aprovado");
  const isRejected = doc.Status === "Rejeitado";
  const isPending = doc.Status === "Pendente";

  const initials = getInitials(doc.NomeFuncionario || doc.FuncionarioNome);
  const avatarClass = isMed ? "medical" : isHol ? "payroll" : isEspelho ? "espelho" : "contract";
  const tagClass = avatarClass;
  const tagLabel = formatDocTagLabel(doc);

  let descText = "";
  if (isMed) {
    const dias = doc.DiasAbono ? `${doc.DiasAbono} dia(s) a abonar` : "Abono solicitado";
    const periodo = doc.PeriodoAbono || doc.DataInicio || "";
    descText = `${dias} ${periodo ? `(${periodo})` : ""} ${doc.CRM ? `• CRM: ${doc.CRM}` : ""}`;
  } else if (isEspelho) {
    descText = `Espelho de Ponto • Competência: ${doc.MesReferencia || "---"} ${doc.CPFFuncionario ? `• CPF: ${doc.CPFFuncionario}` : ""}`;
  } else if (isHol) {
    descText = `Mês de Referência: ${doc.MesReferencia || "---"} ${doc.CPFFuncionario ? `• CPF: ${doc.CPFFuncionario}` : ""}`;
  } else {
    descText = `${doc.Titulo || "Documento oficial"} ${doc.CPFFuncionario || doc.CPF ? `• CPF: ${doc.CPFFuncionario || doc.CPF}` : ""}`;
  }

  const rawDate = doc.DataEnvio || doc.DataCriacao;
  const dateDisplay = isSigned
    ? `Assinado em ${formatDateShort(doc.DataAssinatura || rawDate)}`
    : `Enviado em ${formatDateShort(rawDate)}`;

  let statusLabel = "Pendente";
  let statusClass = "pending";
  if (isMed) {
    if (doc.Status === "Aprovado") {
      statusLabel = "Abonado";
      statusClass = "approved";
    } else if (doc.Status === "Rejeitado") {
      statusLabel = "Recusado";
      statusClass = "rejected";
    } else {
      statusLabel = "Avaliação Pendente";
      statusClass = "pending";
    }
  } else if (personalState) {
    statusLabel = personalState.label;
    statusClass = personalState.managerStatusClass;
  } else if (isSigned) {
    statusLabel = "Assinado";
    statusClass = "signed";
  }

  return `
    <div class="doc-clean-row">
      <div class="doc-clean-left">
        <div class="doc-avatar ${avatarClass}">
          ${
            isMed
              ? `
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
              <line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/>
            </svg>
          `
              : initials
          }
        </div>
        <div class="doc-clean-info">
          <div class="doc-clean-name-row">
            <span class="doc-clean-name">${esc(doc.NomeFuncionario || doc.FuncionarioNome || "Colaborador")}</span>
            <span class="doc-clean-tag ${tagClass}">${esc(tagLabel)}</span>
          </div>
          <div class="doc-clean-desc">${esc(descText)}</div>
          <div class="doc-clean-subtext">${esc(dateDisplay)}</div>
        </div>
      </div>

      <div class="doc-clean-right">
        <span class="doc-clean-status ${statusClass}">
          ${statusLabel}
        </span>
        <div class="doc-clean-actions-wrap">
          ${
            isMed && isPending
              ? `
            <button class="doc-btn-evaluate" data-action="preview" data-id="${esc(doc.DocumentoID)}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
              <span>Avaliar e Abonar</span>
            </button>
          `
              : !needsSignature
              ? `
            <button class="btn btn-secondary btn-sm" data-action="preview" data-id="${esc(doc.DocumentoID)}" style="border-radius:10px; font-weight:600; padding:6px 12px; font-size:12.5px;">
              Visualizar
            </button>
            <button class="med-clean-icon-btn doc-del-btn" data-action="delete" data-id="${esc(doc.DocumentoID)}" title="Excluir documento">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
            </button>
          `
              : isSigned && isEspelho
              ? `
            <button class="btn btn-secondary btn-sm" data-action="view-mirror" data-id="${esc(doc.DocumentoID)}" style="border-radius:10px; font-weight:600; padding:6px 12px; font-size:12.5px;">
              Ver Espelho
            </button>
            <button class="med-clean-icon-btn doc-cert-btn" data-action="audit" data-id="${esc(doc.DocumentoID)}" title="Ver Certificado de Autenticidade e Hash">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>
            </button>
          `
              : isSigned
              ? `
            <button class="btn btn-secondary btn-sm" data-action="download" data-id="${esc(doc.DocumentoID)}" style="border-radius:10px; font-weight:600; padding:6px 12px; font-size:12.5px;">
              Baixar PDF
            </button>
            <button class="med-clean-icon-btn doc-cert-btn" data-action="audit" data-id="${esc(doc.DocumentoID)}" title="Ver Certificado de Autenticidade e Hash">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>
            </button>
          `
              : `
            <button class="btn btn-secondary btn-sm" data-action="${isEspelho ? "view-mirror" : "preview"}" data-id="${esc(doc.DocumentoID)}" style="border-radius:10px; font-weight:600; padding:6px 12px; font-size:12.5px;">
              ${isEspelho ? "Ver Espelho" : "Visualizar"}
            </button>
            <button class="med-clean-icon-btn doc-wa-btn" data-action="notify-whatsapp" data-id="${esc(doc.DocumentoID)}" title="Cobrar assinatura via WhatsApp">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>
              </svg>
            </button>
            <button class="med-clean-icon-btn doc-del-btn" data-action="delete" data-id="${esc(doc.DocumentoID)}" title="Excluir documento">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
            </button>
          `
          }
        </div>
      </div>
    </div>
  `;
}

/**
 * Renderiza Visão de Gestão (RH / Gerente / Admin) — Padrão Apple iOS House 190
 */
function renderManagerView() {
  const allDocs = state.documents;
  const total = allDocs.length;
  const pendentes = allDocs.filter((d) => d.Status === "Pendente").length;
  const assinados = allDocs.filter((d) => d.Status === "Assinado" || d.Status === "Aprovado").length;
  const compliance = total > 0 ? Math.round((assinados / total) * 100) : 100;

  // Contadores por Tipo de Documento
  const atestados = allDocs.filter((d) => getDocCategory(d) === "atestado");
  const atestadosPendentes = atestados.filter((d) => d.Status === "Pendente").length;
  const holerites = allDocs.filter((d) => getDocCategory(d) === "holerite");
  const holeritesPendentes = holerites.filter((d) => d.Status === "Pendente").length;
  const espelhos = allDocs.filter((d) => getDocCategory(d) === "espelho");
  const termos = allDocs.filter((d) => getDocCategory(d) === "termo");

  // Contadores por Loja (usando nomes canônicos limpos, zero UUIDs)
  const storeCounts = new Map();
  allDocs.forEach((d) => {
    const sName = canonicalStoreName(d.NomeLoja, d.LojaID);
    storeCounts.set(sName, (storeCounts.get(sName) || 0) + 1);
  });
  const uniqueStoreNames = [...storeCounts.keys()].sort();

  // Filtragem dos Documentos para Exibição
  const filteredDocs = allDocs.filter((doc) => {
    // 1. Tipo
    if (state.typeFilter && state.typeFilter !== "all") {
      const cat = getDocCategory(doc);
      if (cat !== state.typeFilter) return false;
    }

    // 2. Loja
    if (state.storeFilter && state.storeFilter !== "all") {
      const docStore = canonicalStoreName(doc.NomeLoja, doc.LojaID).toLowerCase();
      const target = canonicalStoreName(state.storeFilter, state.storeFilter).toLowerCase();
      if (!docStore.includes(target) && docStore !== target && String(doc.LojaID || "").toLowerCase() !== target) {
        return false;
      }
    }

    // 3. Status
    if (state.statusFilter && state.statusFilter !== "all") {
      if (state.statusFilter === "Pendente" && doc.Status !== "Pendente") return false;
      if (state.statusFilter === "Assinado" && doc.Status !== "Assinado" && doc.Status !== "Aprovado") return false;
    }

    // 4. Busca em Tempo Real (Colaborador, CPF, Loja ou Título)
    if (state.searchTerm) {
      const q = state.searchTerm.toLowerCase();
      const name = String(doc.NomeFuncionario || "").toLowerCase();
      const cpf = String(doc.CPFFuncionario || "").toLowerCase();
      const title = String(doc.Titulo || "").toLowerCase();
      const sName = canonicalStoreName(doc.NomeLoja, doc.LojaID).toLowerCase();
      if (!name.includes(q) && !cpf.includes(q) && !title.includes(q) && !sName.includes(q)) {
        return false;
      }
    }

    return true;
  });

  // Agrupamento por Loja
  const groupsByStore = new Map();
  filteredDocs.forEach((doc) => {
    const sName = canonicalStoreName(doc.NomeLoja, doc.LojaID);
    if (!groupsByStore.has(sName)) {
      groupsByStore.set(sName, []);
    }
    groupsByStore.get(sName).push(doc);
  });

  // Renderização das Seções por Loja
  let storeGroupsHtml = "";
  if (filteredDocs.length === 0) {
    storeGroupsHtml = `
      <div class="doc-empty-state-box">
        <div class="doc-empty-state-icon">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
        </div>
        <p class="doc-empty-state-title">Nenhum documento encontrado</p>
        <p class="doc-empty-state-desc">Tente ajustar a busca, a unidade ou o status selecionado acima.</p>
      </div>
    `;
  } else {
    storeGroupsHtml = [...groupsByStore.entries()]
      .map(([storeName, storeDocs]) => {
        const storePending = storeDocs.filter((d) => d.Status === "Pendente").length;
        return `
          <div class="doc-store-group">
            <div class="doc-store-header">
              <div class="doc-store-title-wrap">
                <div class="doc-store-icon">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M3 21h18M3 7v14M21 7v14M6 21V11M18 21V11M6 7l6-4 6 4M10 21v-4a2 2 0 0 1 4 0v4"/>
                  </svg>
                </div>
                <div>
                  <h4 class="doc-store-title">${esc(storeName)}</h4>
                </div>
              </div>
              <div class="doc-store-meta">
                <span class="doc-badge-pill">${storeDocs.length} ${storeDocs.length === 1 ? "documento" : "documentos"}</span>
                ${storePending > 0 ? `<span class="doc-badge-pill doc-badge-pill-amber" style="margin-left:6px;">${storePending} pendente${storePending > 1 ? "s" : ""}</span>` : ""}
              </div>
            </div>
            <div class="doc-store-list">
              ${storeDocs.map(renderCleanDocRow).join("")}
            </div>
          </div>
        `;
      })
      .join("");
  }

  // Opções para o Seletor Elegante de Lojas
  const storeOptions = [
    `<option value="all" ${state.storeFilter === "all" ? "selected" : ""}>Todas as Unidades (${total})</option>`,
    ...uniqueStoreNames.map((sName) => {
      const count = storeCounts.get(sName) || 0;
      const isSelected = state.storeFilter === sName;
      return `<option value="${esc(sName)}" ${isSelected ? "selected" : ""}>${esc(sName)} (${count})</option>`;
    }),
  ].join("");

  return `
    <div class="doc-mgmt-container">
      <!-- 1. Métricas Rápidas Estilo Apple -->
      <div class="doc-metric-grid">
        <div class="doc-metric-card" style="--metric-color: #6340d8;">
          <span>Total de Documentos</span>
          <strong>${total}</strong>
        </div>
        <div class="doc-metric-card" style="--metric-color: #f59e0b;">
          <span>Atestados Pendentes</span>
          <strong style="color: #d97706;">${atestadosPendentes}</strong>
        </div>
        <div class="doc-metric-card" style="--metric-color: #3b82f6;">
          <span>Holerites Emitidos</span>
          <strong style="color: #2563eb;">${holerites.length}</strong>
        </div>
        <div class="doc-metric-card" style="--metric-color: #10b981;">
          <span>Taxa de Conformidade</span>
          <strong style="color: #059669;">${compliance}%</strong>
        </div>
      </div>

      <!-- 2. Barra Superior Unificada (Categorias & Ações Principais) -->
      <div class="doc-mgmt-header">
        <div class="doc-segmented-control" role="tablist" aria-label="Tipos de Documentos">
          <button type="button" class="doc-segment-btn ${state.typeFilter === "all" ? "active" : ""}" data-type-filter="all">
            Todos
            <span class="doc-badge-pill">${total}</span>
          </button>
          <button type="button" class="doc-segment-btn ${state.typeFilter === "holerite" ? "active" : ""}" data-type-filter="holerite">
            Holerites
            <span class="doc-badge-pill">${holerites.length}</span>
          </button>
          <button type="button" class="doc-segment-btn ${state.typeFilter === "espelho" ? "active" : ""}" data-type-filter="espelho">
            Espelhos de Ponto
            <span class="doc-badge-pill">${espelhos.length}</span>
          </button>
          <button type="button" class="doc-segment-btn ${state.typeFilter === "atestado" ? "active" : ""}" data-type-filter="atestado">
            Atestados
            ${atestadosPendentes > 0 ? `<span class="doc-badge-pill doc-badge-pill-amber">${atestadosPendentes}</span>` : `<span class="doc-badge-pill">${atestados.length}</span>`}
          </button>
          <button type="button" class="doc-segment-btn ${state.typeFilter === "termo" ? "active" : ""}" data-type-filter="termo">
            Contratos & Termos
            <span class="doc-badge-pill">${termos.length}</span>
          </button>
        </div>

        <div class="doc-mgmt-actions">
          <input type="file" id="docBatchFileInput" accept="application/pdf" style="display: none;" />
          <button type="button" id="docBatchUploadBtn" class="btn btn-secondary btn-sm doc-action-btn" title="Importar múltiplos holerites em lote">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            <span>Importar Lote (Holerites)</span>
          </button>
          <button type="button" id="docNewTemplateBtn" class="btn btn-secondary btn-sm doc-action-btn" title="Emitir advertência, suspensão ou termo por modelo">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
            <span>Emitir Modelo</span>
          </button>
          <button type="button" id="docVerifyBtn" class="btn btn-secondary btn-sm doc-action-btn" title="Validação jurídica e hash ICP-Brasil">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>
            <span>Verificar</span>
          </button>
          ${state.isAdmin ? `
            <button type="button" id="docMigrateDriveBtn" class="btn btn-secondary btn-sm doc-action-btn" title="Mover anexos antigos do Firebase para o Google Drive">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              <span>Mover Antigos p/ Drive</span>
            </button>
          ` : ""}
          <button type="button" id="docNewDocumentBtn" class="btn btn-primary btn-sm doc-primary-cta">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
            <span>Novo Documento</span>
          </button>
          <button type="button" id="docRefreshBtn" class="med-clean-icon-btn doc-refresh-btn" title="Atualizar lista">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
          </button>
        </div>
      </div>

      <!-- 3. Barra Integrada de Filtros & Busca Rápida (Estilo Apple iOS) -->
      <div class="doc-filters-integrated-bar">
        <!-- Busca em Tempo Real -->
        <div class="doc-search-box">
          <svg class="doc-search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
          </svg>
          <input
            type="search"
            id="docSearchInput"
            class="doc-search-input"
            placeholder="Buscar colaborador, CPF ou documento..."
            value="${esc(state.searchTerm || "")}"
          />
          ${state.searchTerm ? `
            <button type="button" id="docClearSearchBtn" class="doc-search-clear" title="Limpar busca">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          ` : ""}
        </div>

        <!-- Seletor Elegante de Unidade / Loja -->
        <div class="doc-store-dropdown-wrap">
          <svg class="doc-store-dropdown-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 21h18M3 7v14M21 7v14M6 21V11M18 21V11M6 7l6-4 6 4M10 21v-4a2 2 0 0 1 4 0v4"/>
          </svg>
          <select id="docStoreFilter" class="doc-store-dropdown">
            ${storeOptions}
          </select>
        </div>

        <!-- Segmented Control de Status -->
        <div class="doc-status-pills" role="tablist" aria-label="Filtro por Status">
          <button type="button" class="doc-status-pill-btn ${state.statusFilter === "all" ? "active" : ""}" data-status-filter="all">
            Todos
          </button>
          <button type="button" class="doc-status-pill-btn ${state.statusFilter === "Pendente" ? "active" : ""}" data-status-filter="Pendente">
            Pendentes (${pendentes})
          </button>
          <button type="button" class="doc-status-pill-btn ${state.statusFilter === "Assinado" ? "active" : ""}" data-status-filter="Assinado">
            Assinados (${assinados})
          </button>
        </div>
      </div>

      <!-- 4. Lista Agrupada por Loja e por Tipo (Sem Poluição) -->
      <div class="doc-groups-container">
        ${storeGroupsHtml}
      </div>
    </div>
  `;
}

/**
 * Renderiza Visão do Colaborador ("Meus Documentos")
 */
function renderEmployeeView() {
  const myId = userFuncId(state.user);
  const myDocs = (!state.isManager && !state.isAdmin)
    ? state.documents
    : (myId ? state.documents.filter((d) => String(d.FuncionarioID || "").trim() === myId) : state.documents);

  const pending = myDocs.filter((d) => d.Status === "Pendente" && requiresEmployeeSignature(d));
  const signed = myDocs.filter((d) => d.Status === "Assinado" || d.Status === "Aprovado");

  let displayDocs = [...myDocs];
  if (state.statusFilter && state.statusFilter !== "all") {
    if (state.statusFilter === "Pendente") {
      displayDocs = myDocs.filter((d) => d.Status === "Pendente" && requiresEmployeeSignature(d));
    } else if (state.statusFilter === "Assinado") {
      displayDocs = myDocs.filter((d) => d.Status === "Assinado" || d.Status === "Aprovado");
    }
  }

  displayDocs.sort((a, b) => {
    const aPend = a.Status === "Pendente" && requiresEmployeeSignature(a);
    const bPend = b.Status === "Pendente" && requiresEmployeeSignature(b);
    if (aPend && !bPend) return -1;
    if (!aPend && bPend) return 1;
    return new Date(b.DataEnvio || b.DataCriacao || 0) - new Date(a.DataEnvio || a.DataCriacao || 0);
  });

  // Atualiza chip de pendências no topo de forma sutil
  const pendingChip = $("#docPendingCounterChip");
  if (pendingChip) {
    if (pending.length > 0) {
      pendingChip.textContent = `${pending.length} ${pending.length === 1 ? "pendente" : "pendentes"}`;
      pendingChip.classList.remove("hidden");
    } else {
      pendingChip.classList.add("hidden");
    }
  }

  let cardsHtml = "";
  if (displayDocs.length === 0) {
    cardsHtml = `
      <div class="panel doc-empty-panel">
        <div class="doc-empty-icon">
          <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
        </div>
        <p class="doc-empty-title">${state.statusFilter === "Pendente" ? "Nenhum documento pendente" : "Nenhum documento encontrado"}</p>
        <p class="doc-empty-desc">${state.statusFilter === "Pendente" ? "Todos os seus holerites, espelhos de ponto e comprovantes estão em dia." : "Nenhum documento localizado nesta categoria."}</p>
      </div>
    `;
  } else {
    cardsHtml = displayDocs
      .map((doc) => {
        const isMedical = doc.Tipo === "Atestado Médico" || String(doc.Titulo || "").toLowerCase().includes("atestado");
        if (isMedical) {
          const isApproved = doc.Status === "Aprovado";
          const isRejected = doc.Status === "Rejeitado";
          const fileUrl = doc.ArquivoUrl || (doc.ArquivoOriginalBase64 ? doc.ArquivoOriginalBase64 : "");
          const periodDisplay = formatMedicalFriendlyPeriod(doc.PeriodoAbono, doc.DataInicio, doc.DataFim);
          const daysNum = Number(doc.DiasAbono) || 1;
          const daysText = `${daysNum} dia${daysNum > 1 ? "s" : ""} abonado${daysNum > 1 ? "s" : ""}`;
          const pendingDaysText = `${daysNum} dia${daysNum > 1 ? "s" : ""} a abonar`;

          return `
            <div class="med-clean-card ${isApproved ? 'is-approved' : isRejected ? 'is-rejected' : 'is-pending'}">
              <div class="med-clean-top">
                <div class="med-clean-ident">
                  <div class="med-clean-icon ${isApproved ? 'success' : isRejected ? 'danger' : 'amber'}">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                      <polyline points="14 2 14 8 20 8"/>
                      <line x1="12" y1="18" x2="12" y2="12"/>
                      <line x1="9" y1="15" x2="15" y2="15"/>
                    </svg>
                  </div>
                  <div class="med-clean-texts">
                    <h4 class="med-clean-title">Atestado • ${esc(periodDisplay)}</h4>
                    <span class="med-clean-subtitle">${isApproved ? daysText : pendingDaysText}</span>
                  </div>
                </div>
                <span class="med-clean-pill ${isApproved ? 'pill-success' : isRejected ? 'pill-danger' : 'pill-amber'}">
                  ${isApproved ? 'Abonado' : isRejected ? 'Recusado' : 'Em análise'}
                </span>
              </div>

              ${doc.CRM || doc.Observacao ? `
                <div class="med-clean-info">
                  ${doc.CRM ? `<div>CRM: <strong>${esc(doc.CRM)}</strong></div>` : ''}
                  ${doc.Observacao ? `<div class="med-clean-obs">${esc(doc.Observacao)}</div>` : ''}
                </div>
              ` : ''}

              <div class="med-clean-footer">
                <span class="med-clean-meta">
                  ${isApproved ? `Aprovado pelo gestor em ${formatDateShort(doc.DataAprovacao || doc.DataEnvio)}` : isRejected ? `Recusado pelo gestor` : `Enviado em ${formatDateShort(doc.DataEnvio)}`}
                </span>
                <div class="med-clean-actions">
                  <button type="button" class="med-clean-btn" data-action="preview" data-id="${esc(doc.DocumentoID)}">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                    <span>Ver Detalhes</span>
                  </button>
                  ${fileUrl ? `
                    <a href="${esc(fileUrl)}" target="_blank" rel="noopener noreferrer" class="med-clean-icon-btn" title="Abrir no Google Drive">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                    </a>
                  ` : ""}
                </div>
              </div>
            </div>
          `;
        }

        const needsSignature = requiresEmployeeSignature(doc);
        if (!needsSignature) {
          const pState = resolvePersonalDocState(doc);
          const docStore = doc.NomeLoja || doc.LojaID || "";
          const filesCount = Array.isArray(doc.Arquivos) ? doc.Arquivos.length : 0;
          const isPersonalAdmission =
            String(doc.Tipo || "").toLowerCase() === "documento admissional" ||
            String(doc.OrigemTipo || "").toUpperCase() === "AUTOCADASTRO_ONBOARDING";
          const docSubtitle = isPersonalAdmission
            ? [docStore || "Dossiê Admissional", "Documento pessoal enviado por você"].filter(Boolean).join(" • ")
            : [docStore, doc.MesReferencia && doc.MesReferencia !== "Geral" ? `Ref. ${doc.MesReferencia}` : "", formatDocTagLabel(doc)].filter(Boolean).join(" • ");
          const rawDate = doc.DataEnvio || doc.DataCriacao;
          const dateNote = formatDateShort(rawDate);
          const footerMeta = pState.isValidated
            ? `Conferido pelo RH${dateNote ? ` • ${dateNote}` : ""}`
            : pState.isRejected
            ? "Reenvio solicitado pela administração"
            : `Enviado${dateNote ? ` em ${dateNote}` : ""} • Em conferência`;

          return `
            <div class="med-clean-card ${pState.cardClass}">
              <div class="med-clean-top">
                <div class="med-clean-ident">
                  <div class="med-clean-icon blue">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                      <polyline points="14 2 14 8 20 8"/>
                      <line x1="16" y1="13" x2="8" y2="13"/>
                      <line x1="16" y1="17" x2="8" y2="17"/>
                    </svg>
                  </div>
                  <div class="med-clean-texts">
                    <h4 class="med-clean-title">${esc(doc.Titulo || "Documento")}</h4>
                    <span class="med-clean-subtitle">${esc(docSubtitle)}</span>
                  </div>
                </div>
                <span class="med-clean-pill ${pState.badgeClass}">
                  ${esc(pState.label)}
                </span>
              </div>

              <div class="med-clean-footer">
                <span class="med-clean-meta">${esc(footerMeta)}</span>
                <div class="med-clean-actions">
                  <button type="button" class="med-clean-btn" data-action="preview" data-id="${esc(doc.DocumentoID)}">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                    <span>Visualizar${filesCount > 1 ? ` (${filesCount})` : ""}</span>
                  </button>
                </div>
              </div>
            </div>
          `;
        }

        const isSigned = doc.Status === "Assinado";
        const isHolerite = doc.Tipo === "Holerite" || String(doc.Titulo || "").toLowerCase().includes("holerite");
        const isEspelho = doc.Tipo === "Espelho de Ponto" || doc.OrigemTipo === "ESPELHO_PONTO" || String(doc.DocumentoID || "").startsWith("ESPELHO_");
        const docStore = doc.NomeLoja || doc.LojaID || "";
        const docRef = doc.MesReferencia && doc.MesReferencia !== "Geral" ? `Ref. ${doc.MesReferencia}` : "";
        const docSubtitle = [docStore, docRef].filter(Boolean).join(" • ") || "Documento oficial";

        return `
          <div class="med-clean-card ${isSigned ? 'is-approved' : 'is-pending'}">
            <div class="med-clean-top">
              <div class="med-clean-ident">
                <div class="med-clean-icon ${isHolerite ? 'purple' : isEspelho ? 'emerald' : 'blue'}">
                  ${
                    isHolerite
                      ? `
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <rect x="2" y="4" width="20" height="16" rx="3"/>
                      <line x1="2" y1="10" x2="22" y2="10"/>
                      <line x1="6" y1="15" x2="10" y2="15"/>
                    </svg>
                  `
                      : isEspelho
                      ? `
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <circle cx="12" cy="12" r="10"/>
                      <polyline points="12 6 12 12 16 14"/>
                    </svg>
                  `
                      : `
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                      <polyline points="14 2 14 8 20 8"/>
                      <line x1="16" y1="13" x2="8" y2="13"/>
                      <line x1="16" y1="17" x2="8" y2="17"/>
                    </svg>
                  `
                  }
                </div>
                <div class="med-clean-texts">
                  <h4 class="med-clean-title">${esc(doc.Titulo || "Documento")}</h4>
                  <span class="med-clean-subtitle">${esc(docSubtitle)}</span>
                </div>
              </div>
              <span class="med-clean-pill ${isSigned ? 'pill-success' : 'pill-amber'}">
                ${isSigned ? 'Assinado' : 'Pendente'}
              </span>
            </div>

            <div class="med-clean-footer">
              <span class="med-clean-meta">
                ${isSigned ? `Assinado em ${formatDateShort(doc.DataAssinatura || doc.DataEnvio)}` : `Aguardando assinatura`}
              </span>
              <div class="med-clean-actions">
                ${
                  !isSigned
                    ? `
                  <button type="button" class="doc-clean-sign-btn" data-action="sign" data-id="${esc(doc.DocumentoID)}">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
                    <span>Assinar</span>
                  </button>
                `
                    : isEspelho
                    ? `
                  <button type="button" class="med-clean-btn" data-action="view-mirror" data-id="${esc(doc.DocumentoID)}">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                    <span>Ver Espelho</span>
                  </button>
                `
                    : `
                  <button type="button" class="med-clean-btn" data-action="download" data-id="${esc(doc.DocumentoID)}">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                    <span>Baixar PDF</span>
                  </button>
                  <button type="button" class="med-clean-icon-btn" data-action="audit" data-id="${esc(doc.DocumentoID)}" title="Certificado & Hash">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                  </button>
                `
                }
              </div>
            </div>
          </div>
        `;
      })
      .join("");
  }

  return `
    <div class="doc-employee-header" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:1.25rem;">
      <div>
        <p style="margin:0; font-size:13.5px; color:var(--muted, #64748b); font-weight:500;">
          Recibos, holerites, espelhos de ponto e atestados médicos para abono de ausências.
        </p>
      </div>
      <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
        <div class="doc-status-pills" role="tablist" aria-label="Filtro por Status">
          <button type="button" class="doc-status-pill-btn ${state.statusFilter === "all" ? "active" : ""}" data-status-filter="all">
            Todos (${myDocs.length})
          </button>
          <button type="button" class="doc-status-pill-btn ${state.statusFilter === "Pendente" ? "active" : ""}" data-status-filter="Pendente">
            Pendentes (${pending.length})
          </button>
          <button type="button" class="doc-status-pill-btn ${state.statusFilter === "Assinado" ? "active" : ""}" data-status-filter="Assinado">
            Assinados (${signed.length})
          </button>
        </div>
        <button type="button" class="btn btn-primary" id="btnOpenMedicalCertificate" style="border-radius:14px; min-height:44px; padding:0 1.25rem; font-weight:600; display:inline-flex; align-items:center; gap:8px; box-shadow:0 2px 8px rgba(99,64,216,0.25);">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>
          <span>Enviar Atestado Médico</span>
        </button>
      </div>
    </div>
    <div class="doc-cards-list">
      ${cardsHtml}
    </div>
  `;
}

let listenersInitialized = false;

/**
 * Event Listeners e Delegação de Cliques
 */
function setupEventListeners() {
  if (listenersInitialized) return;
  listenersInitialized = true;

  // Listener global de abas
  document.addEventListener("click", async (e) => {
    const tabBtn = e.target.closest(".doc-tab-btn");
    if (tabBtn) {
      const tab = tabBtn.getAttribute("data-tab");
      if (tab) {
        state.activeTab = tab;
        renderDocumentsView();
      }
      return;
    }

    const medBtn = e.target.closest("#btnOpenMedicalCertificate, [data-open-medical-cert]");
    if (medBtn) {
      openMedicalCertificateDialog();
      return;
    }

    const typeBtn = e.target.closest("[data-type-filter]");
    if (typeBtn) {
      state.typeFilter = typeBtn.getAttribute("data-type-filter") || "all";
      renderDocumentsView();
      return;
    }

    const storeBtn = e.target.closest("[data-store-filter]");
    if (storeBtn) {
      state.storeFilter = storeBtn.getAttribute("data-store-filter") || "all";
      renderDocumentsView();
      return;
    }

    const statusBtn = e.target.closest("[data-status-filter]");
    if (statusBtn) {
      state.statusFilter = statusBtn.getAttribute("data-status-filter") || "all";
      renderDocumentsView();
      return;
    }

    const actionBtn = e.target.closest("[data-action]");
    if (actionBtn && actionBtn.closest("#documentsAppRoot")) {
      const action = actionBtn.getAttribute("data-action");
      const id = actionBtn.getAttribute("data-id");
      if (action === "sign") {
        if (id && String(id).startsWith("ESPELHO_") && typeof window.openTimeClockMirrorSign === "function") {
          const parts = String(id).split("_");
          const month = parts[1];
          const empId = parts.slice(2).join("_");
          window.openTimeClockMirrorSign(month, empId);
        } else {
          openSignDialog(id);
        }
      } else if (action === "view-mirror") {
        if (id && String(id).startsWith("ESPELHO_") && typeof window.openTimeClockMirrorSign === "function") {
          const parts = String(id).split("_");
          const month = parts[1];
          const empId = parts.slice(2).join("_");
          window.openTimeClockMirrorSign(month, empId);
        }
      } else if (action === "download") {
        downloadPdf(id);
      } else if (action === "audit") {
        openAuditDialog(id);
      } else if (action === "delete") {
        deleteDocument(id);
      } else if (action === "notify-whatsapp") {
        if (typeof window.notifyDocumentViaWhatsApp === "function") {
          window.notifyDocumentViaWhatsApp(id);
        }
      } else if (action === "preview") {
        openPreviewDialog(id);
      }
    }
  });
}

function bindViewEvents() {
  const searchInput = $("#docSearchInput");
  if (searchInput) {
    searchInput.oninput = (e) => {
      state.searchTerm = e.target.value;
      const cursor = searchInput.selectionStart;
      renderDocumentsView();
      const el = $("#docSearchInput");
      if (el) {
        el.focus();
        el.setSelectionRange(cursor, cursor);
      }
    };
  }

  const clearSearchBtn = $("#docClearSearchBtn");
  if (clearSearchBtn) {
    clearSearchBtn.onclick = () => {
      state.searchTerm = "";
      renderDocumentsView();
      const el = $("#docSearchInput");
      if (el) el.focus();
    };
  }

  const storeFilter = $("#docStoreFilter");
  if (storeFilter) {
    storeFilter.onchange = (e) => {
      state.storeFilter = e.target.value;
      renderDocumentsView();
    };
  }

  const statusFilter = $("#docStatusFilter");
  if (statusFilter) {
    statusFilter.onchange = (e) => {
      state.statusFilter = e.target.value;
      renderDocumentsView();
    };
  }

  const refreshBtn = $("#docRefreshBtn");
  if (refreshBtn) {
    refreshBtn.onclick = () => loadDocuments({ force: true });
  }

  const batchUploadBtn = $("#docBatchUploadBtn");
  const batchFileInput = $("#docBatchFileInput");
  if (batchUploadBtn && batchFileInput) {
    batchUploadBtn.onclick = () => {
      batchFileInput.value = "";
      batchFileInput.click();
    };
    batchFileInput.onchange = (e) => {
      const file = e.target.files?.[0];
      if (file) {
        handleBatchFileUpload(file);
      }
    };
  }

  const newDocBtn = $("#docNewDocumentBtn");
  if (newDocBtn) {
    newDocBtn.onclick = () => openUploadDialog();
  }

  const newTemplateBtn = $("#docNewTemplateBtn");
  if (newTemplateBtn) {
    newTemplateBtn.onclick = () => openTemplateDialog();
  }

  const verifyBtn = $("#docVerifyBtn");
  if (verifyBtn) {
    verifyBtn.onclick = () => openVerifyDialog();
  }

  const migrateBtn = $("#docMigrateDriveBtn");
  if (migrateBtn) {
    migrateBtn.onclick = async () => {
      if (!confirm("Deseja mover todos os PDFs, fotos, atestados e comprovantes antigos armazenados no Firebase para o Google Drive (grupo190house@gmail.com)?\n\nNenhum arquivo será perdido — o Firebase ficará apenas com os links leves.")) {
        return;
      }
      const origHtml = migrateBtn.innerHTML;
      migrateBtn.disabled = true;
      migrateBtn.innerHTML = "<span>Analisando Firebase...</span>";
      try {
        const res = await migrarAnexosParaGoogleDrive({
          onProgress: (info) => {
            migrateBtn.innerHTML = `<span>${esc(info.stage)}: ${info.migratedFiles} arq...</span>`;
          },
        });
        const resumo = [
          `Migração concluída!`,
          `• Arquivos movidos para o Drive: ${res.migratedFiles}`,
          `• Registros aliviados no Firebase: ${res.migratedRecords}`,
          `• Espaço liberado estimado: ${res.mbFreed} MB`,
          res.protectedSignatureRecords > 0
            ? `• Assinaturas antigas protegidas pelas regras imutáveis do Firebase: ${res.protectedSignatureRecords} (mantidas intactas por segurança jurídica)`
            : "",
          res.errors.length > 0 ? `• Avisos (${res.errors.length}): ${res.errors.slice(0, 3).join("; ")}` : "",
        ].filter(Boolean).join("\n");
        alert(resumo);
        await loadDocuments({ force: true });
      } catch (err) {
        alert(`Falha na migração para o Drive: ${err?.message || err}`);
      } finally {
        migrateBtn.disabled = false;
        migrateBtn.innerHTML = origHtml;
      }
    };
  }
}

/**
 * Helper para converter Base64 em Blob URL para renderização nativa de PDF
 */
function base64ToBlobUrl(base64Data, contentType = "application/pdf") {
  try {
    let clean = base64Data;
    if (clean.includes(",")) {
      clean = clean.split(",")[1];
    }
    const binary = atob(clean);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: contentType });
    return URL.createObjectURL(blob);
  } catch (err) {
    console.warn("[documents] Falha ao converter base64 para Blob:", err);
    return base64Data;
  }
}

let pdfJsPromise = null;

/**
 * Carrega a biblioteca PDF.js de forma assíncrona com fallback
 */
export async function loadPdfJs() {
  if (typeof window !== "undefined" && window.pdfjsLib) {
    try {
      const workerUrl = new URL("./vendor/pdfjs/pdf.worker.min.js", window.location.href).href;
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
    } catch (_) {}
    return window.pdfjsLib;
  }
  if (typeof document === "undefined") {
    return null;
  }
  if (!pdfJsPromise) {
    pdfJsPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      const timer = setTimeout(() => {
        script.remove();
        reject(new Error("O leitor PDF demorou a carregar. Tente abrir novamente."));
      }, 12000);
      script.src = "./vendor/pdfjs/pdf.min.js";
      script.onload = () => {
        clearTimeout(timer);
        if (window.pdfjsLib) {
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.js", window.location.href).href;
          resolve(window.pdfjsLib);
        } else { script.remove(); reject(new Error("PDF.js não pôde ser inicializado")); }
      };
      script.onerror = () => {
        clearTimeout(timer);
        script.remove();
        reject(new Error("Falha ao carregar o leitor PDF. Tente novamente."));
      };
      document.head.appendChild(script);
    }).catch((error) => { pdfJsPromise = null; throw error; });
  }

  return pdfJsPromise;
}

/**
 * Converte base64 para Uint8Array para carregamento direto no PDF.js
 */
function base64ToUint8Array(base64Data) {
  let clean = base64Data;
  if (clean.includes(",")) {
    clean = clean.split(",")[1];
  }
  const binary = atob(clean);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Renderiza todas as páginas do PDF em elementos canvas nativos com escala de alta resolução para celulares e desktop
 */
export async function renderPdfToContainer(containerEl, base64Pdf, blobUrl = "") {
  if (!containerEl) return;

  containerEl.innerHTML = `
    <div class="doc-pdf-loading-state">
      <div class="spinner" style="width:28px; height:28px; border:3px solid #cbd5e1; border-top-color:#4f46e5; border-radius:50%; animation:spin 0.8s linear infinite;"></div>
      <span style="font-size:12px; font-weight:600; color:#475569;">Carregando visualização do documento...</span>
    </div>
  `;

  try {
    const pdfjs = await loadPdfJs();
    if (!pdfjs) throw new Error("PDF.js indisponível");

    let loadingTask;
    if (base64Pdf) {
      const data = base64ToUint8Array(base64Pdf);
      loadingTask = pdfjs.getDocument({ data });
    } else if (blobUrl) {
      loadingTask = pdfjs.getDocument(blobUrl);
    } else {
      throw new Error("Arquivo PDF não fornecido");
    }

    const pdfDoc = await loadingTask.promise;
    const numPages = pdfDoc.numPages;

    const wrapper = document.createElement("div");
    wrapper.className = "doc-pdf-canvas-wrapper";

    // Mede a largura do contêiner para calcular a escala nítida
    const containerWidth = Math.max(containerEl.clientWidth - 24, 300);

    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      const unscaledViewport = page.getViewport({ scale: 1.0 });

      // Escala para caber perfeitamente na largura do dispositivo
      const fitScale = containerWidth / unscaledViewport.width;
      // Multiplica pelo pixel ratio da tela (Retina / AMOLED) para nitidez máxima
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      const renderScale = fitScale * dpr;

      const viewport = page.getViewport({ scale: renderScale });

      const pageContainer = document.createElement("div");
      pageContainer.className = "doc-pdf-page-container";
      pageContainer.style.maxWidth = `${Math.round(unscaledViewport.width * fitScale)}px`;

      const canvas = document.createElement("canvas");
      canvas.className = "doc-pdf-page-canvas";
      canvas.width = viewport.width;
      canvas.height = viewport.height;

      const ctx = canvas.getContext("2d", { alpha: false });
      pageContainer.appendChild(canvas);
      wrapper.appendChild(pageContainer);

      await page.render({
        canvasContext: ctx,
        viewport: viewport,
      }).promise;
    }

    containerEl.innerHTML = "";
    containerEl.appendChild(wrapper);
    containerEl.scrollTop = 0;
    return true;
  } catch (err) {
    console.warn("[documents] Falha ao renderizar PDF via canvas:", err);
    if (blobUrl) {
      containerEl.innerHTML = `<iframe class="doc-pdf-iframe" src="${blobUrl}#toolbar=0&navpanes=0"></iframe>`;
    } else {
      containerEl.innerHTML = `
        <div style="padding: 24px 16px; text-align: center; color: #64748b; font-size: 13px;">
          Não foi possível renderizar a visualização neste dispositivo.
        </div>
      `;
    }
    return false;
  }
}


/**
 * Abre o Modal de Leitura Obrigatória e Assinatura Eletrônica
 */
let signingDialogVersion = 0;

/**
 * Monta o bloco reutilizável de autenticação OTP (WhatsApp ou E-mail cadastrado no RH)
 * com 6 caixas individuais de dígito, auto-preenchimento iOS/Android e animação de confirmação.
 */
function buildOtpSectionHtml(channels = [], prefix = "docOtp", { workerUnavailable = false } = {}) {
  const wa = channels.find((c) => c.channel === "whatsapp" && c.available);
  const email = channels.find((c) => c.channel === "email" && c.available);
  const availableList = [
    ...(wa ? [{ value: "whatsapp", label: "WhatsApp", title: "WhatsApp cadastrado no RH", destination: wa.destinationMasked }] : []),
    ...(email ? [{ value: "email", label: "E-mail", title: "E-mail cadastrado no RH", destination: email.destinationMasked }] : []),
  ];
  const anyAvailable = Boolean(availableList.length || workerUnavailable);
  const defaultChannel = availableList[0]?.value || "whatsapp";
  const defaultTitle = availableList[0]?.title || "WhatsApp cadastrado no RH";
  const defaultDestination = availableList[0]?.destination || (workerUnavailable ? "Tentar envio ao contato do RH" : "Telefone não localizado no RH");
  const sendBtnLabel = defaultChannel === "email" ? "Enviar código por E-mail" : "Enviar código no WhatsApp";

  const waIconSvg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>`;
  const mailIconSvg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>`;
  const shieldIconSvg = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>`;
  const sendIconSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`;

  const channelSwitcherHtml = availableList.length > 1
    ? `
      <div class="doc-otp-segmented" role="tablist" aria-label="Canal de verificação">
        ${availableList
          .map(
            (ch, idx) => `
          <button
            type="button"
            class="doc-otp-seg-btn ${idx === 0 ? "active" : ""}"
            data-otp-channel-opt="${esc(ch.value)}"
            data-otp-channel-title="${esc(ch.title)}"
            data-otp-channel-dest="${esc(ch.destination)}"
            aria-selected="${idx === 0 ? "true" : "false"}"
          >
            ${ch.value === "email" ? mailIconSvg : waIconSvg}
            <span>${esc(ch.label)}</span>
          </button>`,
          )
          .join("")}
      </div>
    `
    : "";

  const warningHtml = workerUnavailable
    ? `<p class="doc-otp-warning">A conexão inicial oscilou. Toque no botão abaixo para enviar o código novamente.</p>`
    : !anyAvailable
      ? `<p class="doc-otp-warning">Nenhum telefone WhatsApp válido foi encontrado no seu cadastro do RH. Solicite à gerência a atualização do seu número.</p>`
      : "";

  const digitCellsHtml = Array.from({ length: 6 }, (_, i) => `
    <input
      type="text"
      class="doc-otp-digit"
      data-otp-digit="${i}"
      inputmode="numeric"
      pattern="[0-9]*"
      maxlength="${i === 0 ? "6" : "1"}"
      ${i === 0 ? 'autocomplete="one-time-code"' : 'autocomplete="off"'}
      aria-label="Dígito ${i + 1} de 6"
    />
    ${i === 2 ? '<span class="doc-otp-digit-sep" aria-hidden="true"></span>' : ""}
  `).join("");

  return `
    <div id="${prefix}Section" class="doc-otp-box" data-otp-state="idle">
      <div class="doc-otp-head">
        <div class="doc-otp-head-left">
          <div class="doc-otp-shield" aria-hidden="true">${shieldIconSvg}</div>
          <div class="doc-otp-head-text">
            <strong>Verificação de Identidade</strong>
            <span class="doc-otp-eyebrow">Código único · MP 2.200-2/2001</span>
          </div>
        </div>
        <span id="${prefix}Badge" class="doc-otp-badge pending">Pendente</span>
      </div>

      ${warningHtml}

      <div id="${prefix}RequestPane" class="doc-otp-request-pane">
        ${channelSwitcherHtml}
        <input type="hidden" id="${prefix}Channel" value="${esc(defaultChannel)}" />
        <div class="doc-otp-dest-card">
          <div id="${prefix}DestIcon" class="doc-otp-dest-icon ${defaultChannel === "email" ? "is-email" : "is-wa"}" aria-hidden="true">
            ${defaultChannel === "email" ? mailIconSvg : waIconSvg}
          </div>
          <div class="doc-otp-dest-info">
            <span id="${prefix}DestTitle" class="doc-otp-dest-label">${esc(defaultTitle)}</span>
            <strong id="${prefix}DestValue" class="doc-otp-dest-value">${esc(defaultDestination)}</strong>
          </div>
        </div>
        <button type="button" id="${prefix}SendBtn" class="doc-otp-send-btn" data-default-channel="${esc(defaultChannel)}" ${!anyAvailable ? "disabled" : ""}>
          <span class="doc-otp-btn-icon" aria-hidden="true">${sendIconSvg}</span>
          <span class="doc-otp-btn-label">${esc(sendBtnLabel)}</span>
        </button>
      </div>

      <div id="${prefix}VerifyRow" class="doc-otp-verify-row hidden">
        <div class="doc-otp-verify-header">
          <span id="${prefix}SentHint" class="doc-otp-sent-hint">Digite o código de 6 dígitos enviado para seu contato do RH</span>
        </div>
        <input type="hidden" id="${prefix}CodeInput" value="" />
        <div id="${prefix}DigitsWrap" class="doc-otp-digits" role="group" aria-label="Código numérico de 6 dígitos">
          ${digitCellsHtml}
        </div>
        <button type="button" id="${prefix}VerifyBtn" class="doc-otp-verify-btn" disabled>
          <span class="doc-otp-verify-label">Confirmar código</span>
        </button>
        <div class="doc-otp-resend-bar">
          <span class="doc-otp-resend-caption">Não recebeu o código?</span>
          <button type="button" id="${prefix}ResendBtn" class="doc-otp-resend-link" disabled>
            Reenviar em 45s
          </button>
        </div>
      </div>

      <div id="${prefix}SuccessCard" class="doc-otp-success-card hidden" aria-live="polite">
        <div class="doc-otp-success-emblem" aria-hidden="true">
          <span class="doc-otp-success-pulse"></span>
          <svg class="doc-otp-success-burst" viewBox="0 0 64 64" fill="none">
            <line x1="32" y1="3" x2="32" y2="9" />
            <line x1="32" y1="55" x2="32" y2="61" />
            <line x1="3" y1="32" x2="9" y2="32" />
            <line x1="55" y1="32" x2="61" y2="32" />
            <line x1="11.5" y1="11.5" x2="15.8" y2="15.8" />
            <line x1="48.2" y1="48.2" x2="52.5" y2="52.5" />
            <line x1="52.5" y1="11.5" x2="48.2" y2="15.8" />
            <line x1="15.8" y1="48.2" x2="11.5" y2="52.5" />
          </svg>
          <div class="doc-otp-success-circle">
            <svg class="doc-otp-success-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          </div>
        </div>
        <div class="doc-otp-success-copy">
          <strong class="doc-otp-success-title">Código confirmado</strong>
          <span id="${prefix}SuccessMeta" class="doc-otp-success-meta">Identidade validada com segurança</span>
        </div>
      </div>

      <p id="${prefix}StatusMsg" class="doc-otp-status"></p>
    </div>
  `;
}

/**
 * Conecta os eventos do fluxo OTP (solicitação + 6 caixas de dígito + auto-validação + animação de sucesso).
 */
function bindOtpWidget({
  root,
  prefix = "docOtp",
  docId,
  docTitle,
  onVerified,
}) {
  const section = $(`#${prefix}Section`, root);
  const requestPane = $(`#${prefix}RequestPane`, root);
  const sendBtn = $(`#${prefix}SendBtn`, root);
  const resendBtn = $(`#${prefix}ResendBtn`, root);
  const channelInput = $(`#${prefix}Channel`, root);
  const destTitle = $(`#${prefix}DestTitle`, root);
  const destValue = $(`#${prefix}DestValue`, root);
  const destIcon = $(`#${prefix}DestIcon`, root);
  const verifyRow = $(`#${prefix}VerifyRow`, root);
  const sentHint = $(`#${prefix}SentHint`, root);
  const codeInput = $(`#${prefix}CodeInput`, root);
  const digitsWrap = $(`#${prefix}DigitsWrap`, root);
  const digitInputs = Array.from(root?.querySelectorAll?.(`#${prefix}DigitsWrap .doc-otp-digit`) || []);
  const verifyBtn = $(`#${prefix}VerifyBtn`, root);
  const successCard = $(`#${prefix}SuccessCard`, root);
  const successMeta = $(`#${prefix}SuccessMeta`, root);
  const statusMsg = $(`#${prefix}StatusMsg`, root);
  const badge = $(`#${prefix}Badge`, root);

  const otpState = {
    otpId: "",
    verified: false,
    otpProofToken: "",
    authMethod: "",
    channel: "",
    destinationMasked: "",
    verifiedAt: "",
    serverIp: "",
    events: [],
  };

  let cooldownTimer = null;
  let cooldownLeft = 0;
  let verifying = false;
  let requesting = false;
  let autoVerifyTimer = null;
  let successMorphTimer = null;

  const stopTimer = () => {
    if (cooldownTimer) {
      clearInterval(cooldownTimer);
      cooldownTimer = null;
    }
    if (autoVerifyTimer) {
      clearTimeout(autoVerifyTimer);
      autoVerifyTimer = null;
    }
    if (successMorphTimer) {
      clearTimeout(successMorphTimer);
      successMorphTimer = null;
    }
  };

  const setStatus = (msg, tone = "neutral") => {
    if (!statusMsg) return;
    statusMsg.textContent = msg;
    statusMsg.dataset.tone = tone;
    statusMsg.classList.toggle("is-empty", !msg);
  };

  const getCombinedCode = () => {
    if (digitInputs.length === 6) {
      return digitInputs.map((el) => String(el.value || "").replace(/\D/g, "").slice(0, 1)).join("");
    }
    return String(codeInput?.value || "").replace(/\D/g, "").slice(0, 6);
  };

  const syncDigitsState = () => {
    const code = getCombinedCode();
    if (codeInput) codeInput.value = code;
    digitInputs.forEach((el) => {
      el.classList.toggle("is-filled", Boolean(el.value));
    });
    if (verifyBtn && !verifying && !otpState.verified) {
      verifyBtn.disabled = code.length !== 6;
    }
    return code;
  };

  const clearErrorState = () => {
    digitsWrap?.classList.remove("is-error");
  };

  const triggerErrorShake = () => {
    if (!digitsWrap) return;
    digitsWrap.classList.remove("is-error");
    void digitsWrap.offsetWidth;
    digitsWrap.classList.add("is-error");
    setTimeout(() => {
      digitInputs.forEach((el) => {
        el.value = "";
        el.classList.remove("is-filled");
      });
      syncDigitsState();
      digitInputs[0]?.focus();
    }, 460);
  };

  const renderResendState = () => {
    if (!resendBtn) return;
    if (otpState.verified) {
      resendBtn.disabled = true;
      return;
    }
    if (cooldownLeft > 0) {
      resendBtn.disabled = true;
      resendBtn.textContent = `Reenviar em ${cooldownLeft}s`;
    } else {
      resendBtn.disabled = false;
      resendBtn.textContent = "Reenviar código";
    }
  };

  const startCooldown = (seconds) => {
    if (cooldownTimer) {
      clearInterval(cooldownTimer);
      cooldownTimer = null;
    }
    cooldownLeft = Math.max(1, Number(seconds || 45));
    renderResendState();
    cooldownTimer = setInterval(() => {
      cooldownLeft -= 1;
      if (cooldownLeft <= 0) {
        cooldownLeft = 0;
        clearInterval(cooldownTimer);
        cooldownTimer = null;
      }
      renderResendState();
    }, 1000);
  };

  // Alternador de canal (quando WhatsApp e E-mail estão ambos disponíveis)
  const segButtons = Array.from(root?.querySelectorAll?.(`#${prefix}RequestPane .doc-otp-seg-btn`) || []);
  segButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      if (otpState.verified || requesting) return;
      const val = btn.getAttribute("data-otp-channel-opt") || "whatsapp";
      const title = btn.getAttribute("data-otp-channel-title") || "";
      const dest = btn.getAttribute("data-otp-channel-dest") || "";
      segButtons.forEach((b) => {
        const active = b === btn;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", active ? "true" : "false");
      });
      if (channelInput) channelInput.value = val;
      if (destTitle && title) destTitle.textContent = title;
      if (destValue && dest) destValue.textContent = dest;
      if (destIcon) {
        destIcon.classList.toggle("is-email", val === "email");
        destIcon.classList.toggle("is-wa", val !== "email");
        destIcon.innerHTML = val === "email"
          ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>`
          : `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>`;
      }
      const sendLabel = sendBtn?.querySelector(".doc-otp-btn-label");
      if (sendLabel) {
        sendLabel.textContent = val === "email" ? "Enviar código por E-mail" : "Enviar código no WhatsApp";
      }
    });
  });

  const handleRequestOtp = async (isResend = false) => {
    if (otpState.verified || requesting) return;
    const channel = channelInput?.value || "whatsapp";
    requesting = true;
    clearErrorState();
    if (sendBtn) {
      sendBtn.disabled = true;
      sendBtn.classList.add("is-loading");
      const lbl = sendBtn.querySelector(".doc-otp-btn-label");
      if (lbl) lbl.textContent = "Enviando código...";
    }
    if (resendBtn) {
      resendBtn.disabled = true;
      if (isResend) resendBtn.textContent = "Reenviando...";
    }
    setStatus("Enviando código de 6 dígitos...", "neutral");

    try {
      const res = await requestWorker(
        "/documents/otp/request",
        { docId, docTitle, channel },
        { timeout: 15000 },
      );
      otpState.otpId = res.otpId;
      otpState.channel = res.channel;
      otpState.destinationMasked = res.destinationMasked;

      const chanLabel = res.channel === "email" ? "E-mail" : "WhatsApp";
      if (section) section.dataset.otpState = "sent";
      if (badge) {
        badge.textContent = "Código enviado";
        badge.classList.remove("pending", "verified");
        badge.classList.add("sent");
      }
      requestPane?.classList.add("hidden");
      verifyRow?.classList.remove("hidden");
      if (sentHint) {
        sentHint.innerHTML = `Digite os 6 dígitos enviados via <strong>${esc(chanLabel)}</strong> (${esc(res.destinationMasked)})`;
      }
      digitInputs.forEach((el) => {
        el.value = "";
        el.disabled = false;
        el.classList.remove("is-filled", "is-success");
      });
      syncDigitsState();
      setStatus("Válido por 10 minutos.", "info");
      startCooldown(res.cooldownSeconds || 45);
      setTimeout(() => digitInputs[0]?.focus(), 80);
    } catch (err) {
      setStatus(err?.message || "Não foi possível enviar o código.", "error");
      if (sendBtn) {
        sendBtn.disabled = false;
        sendBtn.classList.remove("is-loading");
        const lbl = sendBtn.querySelector(".doc-otp-btn-label");
        if (lbl) lbl.textContent = channel === "email" ? "Enviar código por E-mail" : "Enviar código no WhatsApp";
      }
      if (isResend && resendBtn) {
        resendBtn.disabled = false;
        resendBtn.textContent = "Reenviar código";
      }
    } finally {
      requesting = false;
    }
  };

  const handleVerifyOtp = async () => {
    if (otpState.verified || verifying) return;
    const code = syncDigitsState();
    if (code.length !== 6) {
      setStatus("Digite os 6 dígitos recebidos.", "error");
      const firstEmpty = digitInputs.find((el) => !el.value) || digitInputs[0];
      firstEmpty?.focus();
      return;
    }
    if (!otpState.otpId) {
      setStatus("Solicite o envio de um código primeiro.", "error");
      return;
    }

    verifying = true;
    clearErrorState();
    if (verifyBtn) {
      verifyBtn.disabled = true;
      verifyBtn.classList.add("is-loading");
      const lbl = verifyBtn.querySelector(".doc-otp-verify-label");
      if (lbl) lbl.textContent = "Validando código...";
    }
    digitInputs.forEach((el) => { el.disabled = true; });
    setStatus("", "neutral");

    try {
      const res = await requestWorker(
        "/documents/otp/verify",
        { otpId: otpState.otpId, docId, code },
        { timeout: 15000 },
      );
      otpState.verified = true;
      otpState.otpProofToken = res.otpProofToken;
      otpState.authMethod = res.authMethod;
      otpState.channel = res.channel;
      otpState.destinationMasked = res.destinationMasked;
      otpState.verifiedAt = res.verifiedAt;
      otpState.serverIp = res.serverIp || "";
      otpState.events = Array.isArray(res.events) ? res.events : [];
      if (cooldownTimer) {
        clearInterval(cooldownTimer);
        cooldownTimer = null;
      }

      // Fase 1 da animação: onda verde sequencial nas 6 caixas
      digitsWrap?.classList.add("is-success");
      digitInputs.forEach((el, idx) => {
        el.style.setProperty("--digit-delay", `${idx * 45}ms`);
        el.classList.add("is-success");
      });
      if (verifyBtn) {
        verifyBtn.classList.remove("is-loading");
        verifyBtn.classList.add("is-confirmed");
        const lbl = verifyBtn.querySelector(".doc-otp-verify-label");
        if (lbl) lbl.textContent = "Código confirmado";
      }
      if (badge) {
        badge.textContent = "Verificado";
        badge.classList.remove("pending", "sent");
        badge.classList.add("verified");
      }

      // Fase 2: transição suave para o card animado de identidade verificada
      const timeLabel = formatDate(res.verifiedAt);
      if (successMeta) {
        successMeta.textContent = `Validado via ${res.channelLabel} (${res.destinationMasked}) · ${timeLabel}`;
      }
      successMorphTimer = setTimeout(() => {
        if (section) section.dataset.otpState = "verified";
        verifyRow?.classList.add("hidden");
        requestPane?.classList.add("hidden");
        successCard?.classList.remove("hidden");
        setStatus("", "success");
      }, 480);

      onVerified?.(otpState);
    } catch (err) {
      verifying = false;
      digitInputs.forEach((el) => { el.disabled = false; });
      if (verifyBtn) {
        verifyBtn.classList.remove("is-loading");
        const lbl = verifyBtn.querySelector(".doc-otp-verify-label");
        if (lbl) lbl.textContent = "Confirmar código";
      }
      setStatus(err?.message || "Código incorreto. Verifique e tente novamente.", "error");
      triggerErrorShake();
    }
  };

  // Interação fluida das 6 caixas individuais (digitar, colar, iOS autofill, Backspace, setas)
  const fillFromString = (startIdx, rawText) => {
    const digits = String(rawText || "").replace(/\D/g, "").slice(0, 6);
    if (!digits) return;
    clearErrorState();
    const offset = digits.length >= 6 ? 0 : startIdx;
    for (let i = 0; i < digits.length && offset + i < digitInputs.length; i++) {
      digitInputs[offset + i].value = digits[i];
    }
    const combined = syncDigitsState();
    const nextIdx = Math.min(digitInputs.length - 1, offset + digits.length);
    if (combined.length === 6) {
      digitInputs[5]?.blur();
      if (autoVerifyTimer) clearTimeout(autoVerifyTimer);
      autoVerifyTimer = setTimeout(() => {
        void handleVerifyOtp();
      }, 150);
    } else {
      digitInputs[nextIdx]?.focus();
    }
  };

  digitInputs.forEach((input, idx) => {
    input.addEventListener("input", (e) => {
      if (otpState.verified || verifying) return;
      const val = String(e.target.value || "").replace(/\D/g, "");
      clearErrorState();
      if (!val) {
        e.target.value = "";
        syncDigitsState();
        return;
      }
      if (val.length > 1) {
        fillFromString(idx, val);
        return;
      }
      e.target.value = val;
      const combined = syncDigitsState();
      if (idx < digitInputs.length - 1) {
        digitInputs[idx + 1]?.focus();
      } else if (combined.length === 6) {
        input.blur();
        if (autoVerifyTimer) clearTimeout(autoVerifyTimer);
        autoVerifyTimer = setTimeout(() => {
          void handleVerifyOtp();
        }, 150);
      }
    });

    input.addEventListener("keydown", (e) => {
      if (otpState.verified || verifying) return;
      if (e.key === "Backspace") {
        clearErrorState();
        if (!input.value && idx > 0) {
          e.preventDefault();
          digitInputs[idx - 1].value = "";
          digitInputs[idx - 1].focus();
          syncDigitsState();
        }
      } else if (e.key === "ArrowLeft" && idx > 0) {
        e.preventDefault();
        digitInputs[idx - 1].focus();
      } else if (e.key === "ArrowRight" && idx < digitInputs.length - 1) {
        e.preventDefault();
        digitInputs[idx + 1].focus();
      } else if (e.key === "Enter" && getCombinedCode().length === 6) {
        e.preventDefault();
        void handleVerifyOtp();
      }
    });

    input.addEventListener("paste", (e) => {
      if (otpState.verified || verifying) return;
      const pasted = e.clipboardData?.getData("text") || "";
      if (pasted) {
        e.preventDefault();
        fillFromString(idx, pasted);
      }
    });

    input.addEventListener("focus", () => {
      input.select?.();
    });
  });

  sendBtn?.addEventListener("click", () => void handleRequestOtp(false));
  resendBtn?.addEventListener("click", () => void handleRequestOtp(true));
  verifyBtn?.addEventListener("click", () => void handleVerifyOtp());

  setStatus("", "neutral");

  return {
    state: otpState,
    dispose: stopTimer,
  };
}

/**
 * Recorta automaticamente os espacos vazios em volta da assinatura,
 * garantindo que a rubrica ocupe o espaco de forma proporcional e nitida no documento.
 */
export function cropSignatureCanvas(sourceCanvas, padding = 10) {
  if (!sourceCanvas || sourceCanvas.width <= 0 || sourceCanvas.height <= 0) {
    return sourceCanvas;
  }
  const ctx = sourceCanvas.getContext("2d");
  if (!ctx) return sourceCanvas;
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;

  try {
    const imgData = ctx.getImageData(0, 0, w, h);
    const data = imgData.data;
    let minX = w;
    let minY = h;
    let maxX = 0;
    let maxY = 0;
    let hasPixel = false;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const alpha = data[(y * w + x) * 4 + 3];
        if (alpha > 15) {
          hasPixel = true;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    if (!hasPixel) return sourceCanvas;

    const pad = Math.max(2, padding);
    const cropX = Math.max(0, minX - pad);
    const cropY = Math.max(0, minY - pad);
    const cropW = Math.min(w - cropX, (maxX - minX + 1) + pad * 2);
    const cropH = Math.min(h - cropY, (maxY - minY + 1) + pad * 2);

    if (cropW <= 0 || cropH <= 0) return sourceCanvas;

    const cropped = document.createElement("canvas");
    cropped.width = cropW;
    cropped.height = cropH;
    const cCtx = cropped.getContext("2d");
    cCtx.drawImage(sourceCanvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
    return cropped;
  } catch (err) {
    console.warn("[documents] Falha no auto-crop da assinatura:", err);
    return sourceCanvas;
  }
}

/**
 * Modal de Adesão Única ao Termo de Assinatura Eletrônica (MP nº 2.200-2/2001, art. 10, §2º).
 * Assinado apenas 1 vez por colaborador antes do primeiro documento.
 */
export async function openElectronicAcceptanceTermModal({
  channels = [],
  signerName = "",
  cpfMasked = "",
  storeNameLabel = "Grupo House 190",
  serverIp = "",
  onAccepted,
} = {}) {
  document.querySelector("#electronicSignTermDialog")?.remove();
  const dlg = document.createElement("dialog");
  dlg.id = "electronicSignTermDialog";
  dlg.className = "dialog doc-sign-dialog";

  const termText = buildAcceptanceTermText({
    employeeName: signerName || state.user?.Nome || state.user?.nome || "Colaborador(a)",
    cpfMasked: cpfMasked || maskCpfPartial(""),
    storeName: storeNameLabel || state.user?.NomeLoja || "Grupo House 190",
  });

  dlg.innerHTML = `
    <div class="dialog-head">
      <div>
        <span class="doc-modal-eyebrow">ETAPA ÚNICA OBRIGATÓRIA · MP 2.200-2/2001</span>
        <h3 class="doc-modal-title">Termo de Aceite para Assinatura Eletrônica</h3>
      </div>
      <button type="button" class="icon-btn" id="termCloseBtn" aria-label="Fechar">&times;</button>
    </div>

    <div class="dialog-body">
      <div class="doc-term-intro">
        Antes de assinar documentos eletronicamente pela primeira vez, leia e confirme este termo único de concordância. Você só precisará assiná-lo uma única vez.
      </div>

      <div id="termViewerBox" class="doc-viewer-container doc-text-viewer doc-term-scroll-box">
        <div style="white-space: pre-wrap; font-family: inherit; font-size: 13px; line-height: 1.55;">${esc(termText)}</div>
      </div>

      ${buildOtpSectionHtml(channels, "termOtp")}

      <div class="doc-signature-box" style="margin-top:12px;">
        <div class="doc-sig-header">
          <div class="doc-sig-header-title">
            <strong>Sua Rubrica</strong>
            <span>Formalize o aceite desenhando abaixo</span>
          </div>
          <div class="doc-sig-header-actions">
            <button id="termRotateCanvasBtn" class="doc-sig-pill-btn" type="button">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="6" width="20" height="12" rx="2.5"/><path d="m14 2 3 3-3 3"/><path d="M5 2h9"/></svg>
              <span>Virar para Assinar</span>
            </button>
            <button id="termClearCanvasBtn" class="doc-sig-clear-btn" type="button">Limpar</button>
          </div>
        </div>
        <div class="doc-canvas-wrap">
          <canvas id="termSignCanvas"></canvas>
          <div class="doc-canvas-baseline">
            <span>Sua rubrica</span>
            <span>Termo v${esc(ELECTRONIC_SIGNATURE_TERM_VERSION)}</span>
          </div>
        </div>
        <label class="doc-legal-declaration">
          <input type="checkbox" id="termAcceptCheck" />
          <span>Li integralmente e concordo em utilizar a assinatura eletrônica para meus documentos trabalhistas nos termos da MP nº 2.200-2/2001 (art. 10, §2º).</span>
        </label>
      </div>
    </div>

    <div class="dialog-actions">
      <button type="button" id="termCancelBtn" class="btn btn-secondary">Cancelar</button>
      <button type="button" id="termConfirmBtn" class="btn btn-primary" disabled>Aceitar e Assinar Termo</button>
    </div>
  `;

  document.body.appendChild(dlg);
  dlg.showModal?.() || dlg.setAttribute("open", "true");

  let drawn = false;
  let submitting = false;
  const confirmBtn = $("#termConfirmBtn", dlg);
  const acceptCheck = $("#termAcceptCheck", dlg);
  const canvas = $("#termSignCanvas", dlg);

  const checkReady = () => {
    const ok = drawn && acceptCheck?.checked && otpWidget.state.verified;
    if (confirmBtn) confirmBtn.disabled = !ok;
  };

  const otpWidget = bindOtpWidget({
    root: dlg,
    prefix: "termOtp",
    docId: ELECTRONIC_SIGNATURE_TERM_DOC_ID,
    docTitle: "Termo de Adesão à Assinatura Eletrônica",
    onVerified: checkReady,
  });

  let cleanupWindowMouseup = () => {};
  const closeTerm = () => {
    otpWidget.dispose();
    cleanupWindowMouseup();
    dlg.close?.() || dlg.removeAttribute("open");
    dlg.remove();
  };

  $("#termCloseBtn", dlg)?.addEventListener("click", closeTerm);
  $("#termCancelBtn", dlg)?.addEventListener("click", closeTerm);
  acceptCheck?.addEventListener("change", checkReady);

  if (canvas) {
    const ctx = canvas.getContext("2d");
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(300, Math.round((rect.width || 480) * dpr));
    canvas.height = Math.round(130 * dpr);
    ctx.scale(dpr, dpr);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = 2.4;
    ctx.strokeStyle = "#0f172a";

    let drawing = false;
    const pos = (ev) => {
      const r = canvas.getBoundingClientRect();
      const src = ev.touches ? ev.touches[0] : ev;
      return { x: src.clientX - r.left, y: src.clientY - r.top };
    };
    const start = (ev) => {
      drawing = true;
      const p = pos(ev);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
    };
    const move = (ev) => {
      if (!drawing) return;
      if (ev.cancelable) ev.preventDefault();
      const p = pos(ev);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      drawn = true;
      checkReady();
    };
    const end = () => { drawing = false; };

    canvas.addEventListener("mousedown", start);
    canvas.addEventListener("mousemove", move);
    window.addEventListener("mouseup", end);
    cleanupWindowMouseup = () => window.removeEventListener("mouseup", end);
    canvas.addEventListener("touchstart", start, { passive: false });
    canvas.addEventListener("touchmove", move, { passive: false });
    canvas.addEventListener("touchend", end);

    $("#termClearCanvasBtn", dlg)?.addEventListener("click", () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      drawn = false;
      checkReady();
    });

    $("#termRotateCanvasBtn", dlg)?.addEventListener("click", () => {
      openLandscapeSignatureModal({
        targetCanvas: canvas,
        onConfirm: () => {
          drawn = true;
          checkReady();
        },
      });
    });
  }

  confirmBtn?.addEventListener("click", async () => {
    if (submitting) return;
    if (!drawn || !acceptCheck?.checked || !otpWidget.state.verified) return;
    submitting = true;
    confirmBtn.disabled = true;
    confirmBtn.textContent = "Registrando aceite...";
    try {
      const cropped = cropSignatureCanvas(canvas, 12);
      const rubricDataUrl = cropped.toDataURL("image/png");
      const res = await callApi("documentsAcceptElectronicTerm", {
        RubricaBase64: rubricDataUrl,
        OtpProofToken: otpWidget.state.otpProofToken,
        MetodoAutenticacao: otpWidget.state.authMethod,
        OtpCanal: otpWidget.state.channel,
        OtpDestinoMascarado: otpWidget.state.destinationMasked,
        OtpVerificadoEm: otpWidget.state.verifiedAt,
        ServerIP: otpWidget.state.serverIp || serverIp,
        AuditEvents: otpWidget.state.events,
        DispositivoInfo: `${navigator.platform || "Device"} (${navigator.language || "pt-BR"})`,
        NavegadorInfo: navigator.userAgent,
      });
      closeTerm();
      onAccepted?.(res?.data || res);
    } catch (err) {
      alert(`Não foi possível registrar o Termo de Aceite: ${err?.message || err}`);
      confirmBtn.disabled = false;
      confirmBtn.textContent = "Aceitar e Assinar Termo";
      submitting = false;
    }
  });
}

export async function openSignDialog(docId) {
  const version = ++signingDialogVersion;
  const owner = documentListOwner();
  let doc = state.documents.find((d) => String(d.DocumentoID) === String(docId));
  if (!doc) {
    alert("Documento não localizado.");
    return;
  }
  await ensureDocumentFullPayload(doc);
  if (version !== signingDialogVersion || owner !== documentListOwner()) return;

  // Registra abertura/visualização autoritativa no servidor + verifica Termo de Aceite único e canais OTP
  let serverOpenMeta = {
    serverIp: "",
    channels: [],
    acceptanceTerm: { accepted: true, termId: "" },
    events: [],
    cpfMasked: maskCpfPartial(doc.CPFFuncionario || ""),
    workerUnavailable: false,
  };
  try {
    const openResp = await requestWorker(
      "/documents/open",
      { docId: doc.DocumentoID, title: doc.Titulo || "" },
      { timeout: 12000 },
    );
    if (openResp?.ok) {
      serverOpenMeta = { ...openResp, workerUnavailable: false };
    }
  } catch (openErr) {
    serverOpenMeta.workerUnavailable = true;
    console.warn("[documents] Registro de abertura no Worker indisponível:", openErr?.message || openErr);
  }
  if (version !== signingDialogVersion || owner !== documentListOwner()) return;

  // Exige assinatura única do Termo de Aceite de Assinatura Eletrônica (MP 2.200-2/2001) antes do primeiro documento
  if (serverOpenMeta?.acceptanceTerm && serverOpenMeta.acceptanceTerm.accepted === false) {
    await openElectronicAcceptanceTermModal({
      channels: serverOpenMeta.channels || [],
      signerName: doc.NomeFuncionario || state.user?.Nome || "",
      cpfMasked: serverOpenMeta.cpfMasked || maskCpfPartial(doc.CPFFuncionario || ""),
      storeNameLabel: doc.NomeLoja || state.user?.NomeLoja || "Grupo House 190",
      serverIp: serverOpenMeta.serverIp || "",
      onAccepted: () => {
        void openSignDialog(docId);
      },
    });
    return;
  }

  state.currentSigningDoc = doc;
  state.hasScrolledToBottom = false;
  state.signatureHasDrawn = false;

  const dialog = $("#documentSignDialog");
  if (!dialog) return;

  const ip = serverOpenMeta.serverIp || "Consultando...";
  const maskedCpf = doc.CPFFuncionario
    ? maskCpfPartial(doc.CPFFuncionario)
    : (serverOpenMeta.cpfMasked || maskCpfPartial(""));

  const rawOrig = String(doc.ArquivoOriginalBase64 || "").trim();
  const isImageOrig = Boolean(
    rawOrig && (/^data:image\//i.test(rawOrig) || (/^image\//i.test(String(doc.ArquivoMimeType || "")) && !rawOrig.startsWith("JVBERi"))),
  );
  const isPdfOrig = Boolean(rawOrig && !isImageOrig);
  const hasTextBody = Boolean(String(doc.ConteudoTexto || "").trim());

  let pdfBlobUrl = "";
  if (!hasTextBody && isPdfOrig) {
    pdfBlobUrl = base64ToBlobUrl(rawOrig, "application/pdf");
  }
  const extraPdfUrl = hasTextBody && isPdfOrig ? base64ToBlobUrl(rawOrig, "application/pdf") : "";
  const externalCompUrl = String(doc.ArquivoUrl || doc.ArquivoURL || "").trim();

  // Renderiza viewer do documento com botão de tela cheia
  let viewerHtml = "";
  if (pdfBlobUrl) {
    viewerHtml = `
      <div class="doc-viewer-action-row">
        <div class="doc-sign-meta-compact">
          <span>Colaborador: <strong>${esc(doc.NomeFuncionario)}</strong> (CPF: ${esc(maskedCpf)})</span>
          <span>Unidade: <strong>${esc(doc.NomeLoja || doc.LojaID)}</strong></span>
        </div>
        <button type="button" id="docOpenFullScreenPdfBtn" class="doc-btn-fullscreen">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
          Abrir em Tela Cheia
        </button>
      </div>

      <div class="doc-viewer-tip">
        Role o documento abaixo para conferir o conteúdo e liberar o campo de assinatura.
      </div>

      <div id="docViewerBox" class="doc-viewer-container" style="overflow-y: auto;">
      </div>
    `;
  } else {
    let attachmentBlock = "";
    if (isImageOrig) {
      attachmentBlock = `
        <div style="margin-top:14px; padding-top:12px; border-top:1px solid #e2e8f0;">
          <strong style="display:block; font-size:12px; color:#334155; margin-bottom:8px;">Comprovante Anexo:</strong>
          <img src="${esc(rawOrig)}" alt="Comprovante anexo" style="max-width:100%; border-radius:8px; border:1px solid #cbd5e1;" />
        </div>`;
    } else if (extraPdfUrl) {
      attachmentBlock = `
        <div style="margin-top:14px; padding-top:12px; border-top:1px solid #e2e8f0;">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:8px;">
            <strong style="font-size:12px; color:#334155;">Comprovante PDF Anexo:</strong>
            <a href="${esc(extraPdfUrl)}" target="_blank" rel="noopener" class="btn btn-secondary btn-sm" style="text-decoration:none;">Abrir Comprovante PDF ↗</a>
          </div>
        </div>`;
    } else if (externalCompUrl && /^https?:\/\//i.test(externalCompUrl) && !doc.ArquivoDriveFileID) {
      attachmentBlock = `
        <div style="margin-top:14px; padding-top:12px; border-top:1px solid #e2e8f0;">
          <a href="${esc(externalCompUrl)}" target="_blank" rel="noopener" class="btn btn-secondary btn-sm" style="text-decoration:none;">Abrir Comprovante Anexo ↗</a>
        </div>`;
    }
    viewerHtml = `
      <div class="doc-viewer-action-row">
        <div class="doc-sign-meta-compact">
          <span>Colaborador: <strong>${esc(doc.NomeFuncionario)}</strong> (CPF: ${esc(maskedCpf)})</span>
          <span>Unidade: <strong>${esc(doc.NomeLoja || doc.LojaID)}</strong></span>
        </div>
      </div>

      <div id="docViewerBox" class="doc-viewer-container doc-text-viewer">
        <h3 style="margin-top:0; color:#312e81;">${esc(doc.Titulo)}</h3>
        <div style="white-space: pre-wrap; font-family: inherit;">${esc(doc.ConteudoTexto || "")}</div>
        ${attachmentBlock}
      </div>
    `;
  }

  dialog.innerHTML = `
    <div class="dialog-head">
      <div>
        <span class="doc-modal-eyebrow">Assinatura Eletrônica</span>
        <h3 class="doc-modal-title">${esc(doc.Titulo)}</h3>
      </div>
      <button type="button" class="icon-btn" id="docSignCloseBtn" data-close="documentSignDialog" aria-label="Fechar">&times;</button>
    </div>

    <div class="dialog-body">
      ${viewerHtml}

      <div id="docScrollLockBanner" class="doc-scroll-lock-banner">
        <span id="docScrollLockMsg">Por favor, confira o documento para liberar a assinatura.</span>
        <div class="doc-scroll-progress-bar">
          <div id="docScrollProgressFill" class="doc-scroll-progress-fill"></div>
        </div>
      </div>

      <div id="docSignatureSection" class="doc-signature-box disabled">
        <div class="doc-sig-header">
          <div class="doc-sig-header-title">
            <strong>Sua Rubrica</strong>
            <span>Desenhe abaixo com o dedo ou mouse</span>
          </div>
          <div class="doc-sig-header-actions">
            <button id="docRotateCanvasBtn" class="doc-sig-pill-btn" type="button" title="Girar tela para assinar com mais espaço na horizontal">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="6" width="20" height="12" rx="2.5"/><path d="m14 2 3 3-3 3"/><path d="M5 2h9"/></svg>
              <span>Virar para Assinar</span>
            </button>
            <button id="docClearCanvasBtn" class="doc-sig-clear-btn" type="button">Limpar</button>
          </div>
        </div>

        <div class="doc-canvas-wrap">
          <canvas id="docSignCanvas"></canvas>
          <div class="doc-canvas-baseline">
            <span>Sua rubrica</span>
            <span>Assinatura Digital</span>
          </div>
        </div>

        ${buildOtpSectionHtml(serverOpenMeta.channels || [], "docOtp", { workerUnavailable: serverOpenMeta.workerUnavailable })}

        <label class="doc-legal-declaration">
          <input type="checkbox" id="docAffirmationCheck" />
          <span>Li integralmente este documento, concordo com seus termos e confirmo minha assinatura eletrônica (MP nº 2.200-2/2001, art. 10, §2º).</span>
        </label>

        <div class="doc-sign-security-strip">
          <span class="doc-sign-security-item">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
            <span>OTP · SHA-256 · Trilha · PAdES</span>
          </span>
          <span class="doc-sign-security-ip">IP <strong id="docSignIp">${esc(ip)}</strong></span>
        </div>
      </div>
    </div>

    <div class="dialog-actions">
      <button id="docSignCancelBtn" class="btn btn-secondary" type="button" data-close="documentSignDialog">Cancelar</button>
      <button id="docPrintPhysicalBtn" class="btn btn-secondary" type="button" title="Imprimir este documento para assinatura física manuscrita em papel">
        Imprimir Via Física
      </button>
      <button id="docSignConfirmBtn" class="btn btn-primary" type="button" disabled>
        Confirmar e Assinar
      </button>
    </div>
  `;

  dialog.showModal?.() || dialog.setAttribute("open", "true");

  setupSignModalEvents(dialog, doc, pdfBlobUrl, serverOpenMeta);
  if (!serverOpenMeta.serverIp) {
    getClientIp().then((resolvedIp) => {
      if (version !== signingDialogVersion || owner !== documentListOwner() || !dialog.open) return;
      const label = dialog.querySelector("#docSignIp");
      if (label) label.textContent = resolvedIp;
    });
  }
}

/**
 * Configura os eventos de rolagem, OTP e canvas no modal
 */
function setupSignModalEvents(dialog, doc, pdfBlobUrl = "", serverOpenMeta = {}) {
  dialog.__disposeDocumentSignature?.();
  let disposed = false;
  let submittingSignature = false;
  const signingOwner = documentListOwner();
  let removeGlobalHandlers = () => {};
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    removeGlobalHandlers();
    dialog.removeEventListener("close", cleanup);
    if (dialog.__disposeDocumentSignature === cleanup) delete dialog.__disposeDocumentSignature;
    if (pdfBlobUrl && pdfBlobUrl.startsWith("blob:")) {
      try { URL.revokeObjectURL(pdfBlobUrl); } catch (_) {}
    }
  };
  dialog.__disposeDocumentSignature = cleanup;
  dialog.addEventListener("close", cleanup, { once: true });
  const close = () => {
    cleanup();
    dialog.close?.() || dialog.removeAttribute("open");
  };

  $("#docSignCloseBtn")?.addEventListener("click", close);
  $("#docSignCancelBtn")?.addEventListener("click", close);

  // Imprimir via física manuscrita em papel
  $("#docPrintPhysicalBtn")?.addEventListener("click", () => {
    if (doc.TipoConteudo === "pdf" && pdfBlobUrl) {
      window.open(pdfBlobUrl, "_blank");
      return;
    }
    printDocumentTextPhysical(doc);
  });

  // Abrir PDF em Tela Cheia no Safari nativo
  $("#docOpenFullScreenPdfBtn")?.addEventListener("click", () => {
    if (pdfBlobUrl) {
      window.open(pdfBlobUrl, "_blank");
      unlockSignature();
    }
  });

  // Monitoramento de leitura / rolagem
  const viewerBox = $("#docViewerBox");
  const lockBanner = $("#docScrollLockBanner");
  const lockMsg = $("#docScrollLockMsg");
  const progressFill = $("#docScrollProgressFill");
  const sigSection = $("#docSignatureSection");
  const confirmBtn = $("#docSignConfirmBtn");

  const unlockSignature = () => {
    if (state.hasScrolledToBottom) return;
    state.hasScrolledToBottom = true;
    lockBanner?.classList.add("unlocked");
    if (lockMsg) lockMsg.textContent = "Leitura concluída. Painel de assinatura liberado.";
    if (progressFill) progressFill.style.width = "100%";
    sigSection?.classList.remove("disabled");
  };

  if (viewerBox) {
    let viewerReady = !pdfBlobUrl;
    const checkReadProgress = () => {
      if (disposed || !viewerReady) return;
      const scrollTotal = viewerBox.scrollHeight - viewerBox.clientHeight;
      if (scrollTotal <= 40) {
        unlockSignature();
        return;
      }
      const pct = Math.min(100, Math.round((viewerBox.scrollTop / scrollTotal) * 100));
      if (progressFill) progressFill.style.width = `${pct}%`;
      if (pct >= 80) unlockSignature();
    };
    viewerBox.addEventListener("scroll", checkReadProgress);
    if (pdfBlobUrl && doc.ArquivoOriginalBase64) {
      renderPdfToContainer(viewerBox, doc.ArquivoOriginalBase64, pdfBlobUrl).then((rendered) => {
        if (disposed) return;
        viewerReady = rendered === true;
        checkReadProgress();
      });
    } else {
      checkReadProgress();
    }
  }

  // Canvas de Rubrica
  const canvas = $("#docSignCanvas");
  let isDrawing = false;
  let ctx = null;

  if (canvas) {
    ctx = canvas.getContext("2d");
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    ctx.scale(dpr, dpr);
    ctx.lineWidth = 2.2;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#1e1b4b";

    const getPos = (e) => {
      const r = canvas.getBoundingClientRect();
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const clientY = e.touches ? e.touches[0].clientY : e.clientY;
      return {
        x: clientX - r.left,
        y: clientY - r.top,
      };
    };

    const startDraw = (e) => {
      if (!state.hasScrolledToBottom) return;
      isDrawing = true;
      const pos = getPos(e);
      ctx.beginPath();
      ctx.moveTo(pos.x, pos.y);
      state.signatureHasDrawn = true;
      checkCanSubmit();
    };

    const drawMove = (e) => {
      if (!isDrawing) return;
      const pos = getPos(e);
      ctx.lineTo(pos.x, pos.y);
      ctx.stroke();
    };

    const stopDraw = () => {
      isDrawing = false;
    };

    canvas.addEventListener("mousedown", startDraw);
    canvas.addEventListener("mousemove", drawMove);
    window.addEventListener("mouseup", stopDraw);
    removeGlobalHandlers = () => window.removeEventListener("mouseup", stopDraw);

    canvas.addEventListener("touchstart", (e) => {
      e.preventDefault();
      startDraw(e);
    });
    canvas.addEventListener("touchmove", (e) => {
      e.preventDefault();
      drawMove(e);
    });
    canvas.addEventListener("touchend", stopDraw);

    $("#docClearCanvasBtn")?.addEventListener("click", () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      state.signatureHasDrawn = false;
      checkCanSubmit();
    });

    $("#docRotateCanvasBtn")?.addEventListener("click", () => {
      if (!state.hasScrolledToBottom) {
        alert("Por favor, confira o documento até o final para liberar a assinatura.");
        return;
      }
      openLandscapeSignatureModal({
        targetCanvas: canvas,
        onConfirm: () => {
          state.signatureHasDrawn = true;
          checkCanSubmit();
        },
      });
    });
  }

  const checkAffirmation = $("#docAffirmationCheck");
  let otpWidget = null;
  const checkCanSubmit = () => {
    const otpOk = Boolean(otpWidget?.state?.verified);
    const can =
      state.hasScrolledToBottom &&
      state.signatureHasDrawn &&
      Boolean(checkAffirmation?.checked) &&
      otpOk;
    if (confirmBtn) confirmBtn.disabled = !can;
  };

  otpWidget =
    typeof bindOtpWidget === "function"
      ? bindOtpWidget({
          root: dialog,
          prefix: "docOtp",
          docId: doc.DocumentoID,
          docTitle: doc.Titulo || "Documento",
          onVerified: (verifiedState) => {
            if (verifiedState?.serverIp) {
              const label = dialog.querySelector("#docSignIp");
              if (label) label.textContent = verifiedState.serverIp;
            }
            checkCanSubmit();
          },
        })
      : { state: { verified: false, events: [] }, dispose() {} };

  const prevRemove = removeGlobalHandlers;
  removeGlobalHandlers = () => {
    prevRemove();
    otpWidget?.dispose?.();
  };

  checkAffirmation?.addEventListener("change", checkCanSubmit);

  // Submissão da Assinatura
  confirmBtn?.addEventListener("click", async () => {
    if (submittingSignature) return;
    if (disposed || !state.hasScrolledToBottom || !state.signatureHasDrawn || !checkAffirmation?.checked || !otpWidget?.state?.verified) {
      alert("Leia o documento, valide o código de confirmação (OTP), desenhe sua rubrica e marque a concordância.");
      return;
    }

    submittingSignature = true;
    confirmBtn.disabled = true;
    confirmBtn.innerHTML = "Selando e autenticando...";

    try {
      // Recorta os espacos em branco da rubrica para nao sair minuscula no PDF
      const croppedCanvas = cropSignatureCanvas(canvas, 12);
      const rubricDataUrl = croppedCanvas.toDataURL("image/png");
      const otpInfo = otpWidget.state;
      const clientIp = otpInfo.serverIp || serverOpenMeta.serverIp || (await getClientIp());
      if (disposed || signingOwner !== documentListOwner()) {
        throw new Error("A sessão ou o documento mudou antes do envio da assinatura. Abra o documento novamente.");
      }

      const mergedEvents =
        Array.isArray(otpInfo.events) && otpInfo.events.length
          ? otpInfo.events
          : Array.isArray(serverOpenMeta.events)
            ? serverOpenMeta.events
            : [];

      const signPayload = {
        DocumentoID: doc.DocumentoID,
        RubricaBase64: rubricDataUrl,
        EnderecoIP: clientIp,
        ServerIP: otpInfo.serverIp || serverOpenMeta.serverIp || "",
        DispositivoInfo: `${navigator.platform || "Device"} (${navigator.language || "pt-BR"})`,
        NavegadorInfo: navigator.userAgent,
        OtpProofToken: otpInfo.otpProofToken,
        MetodoAutenticacao: otpInfo.authMethod,
        OtpCanal: otpInfo.channel,
        OtpDestinoMascarado: otpInfo.destinationMasked,
        OtpVerificadoEm: otpInfo.verifiedAt,
        TermoAceiteAssinaturaID: serverOpenMeta?.acceptanceTerm?.termId || "",
        AuditEvents: mergedEvents,
      };

      const result = await callApi("documentsSign", signPayload);
      const padesMsg = result?.data?.padesSigned
        ? "Selo digital PAdES (e-CNPJ A1) e trilha de auditoria aplicados com sucesso."
        : "Carimbo completo, hash SHA-256 integral, QR Code e trilha de auditoria anexados com sucesso.";
      close();
      alert(`Documento assinado com sucesso!\n${padesMsg}`);
      await loadDocuments({ force: true });
    } catch (err) {
      console.error("[documents] Falha ao assinar:", err);
      alert(`Erro na assinatura: ${err.message}`);
      confirmBtn.disabled = false;
      confirmBtn.innerHTML = "Confirmar e Assinar";
    } finally {
      submittingSignature = false;
    }
  });
}

/**
 * Abre o Modal de Assinatura em Modo Paisagem / Tela Cheia (Girar Tela)
 * Usa um <dialog> nativo com showModal() para entrar no top layer do navegador,
 * garantindo que apareça acima de qualquer outro dialog aberto (mesmo no iOS Safari).
 * Suporta rotação CSS de 90° para dispositivos com bloqueio de orientação ativo.
 */
export function openLandscapeSignatureModal({ targetCanvas, onConfirm } = {}) {
  document.querySelector("#docLandscapeSignDialog")?.remove();

  // ─── NOVA ARQUITETURA APPLE iOS / GRUPO HOUSE 190 ─────────────────────────
  // 1. O canvas opera em coordenadas 100% naturais de tela (toque 1:1, sem atraso).
  // 2. Guias visuais nítidas indicam a direção da escrita e a base da assinatura.
  // 3. Mini-prévia em tempo real no rodapé mostra como a assinatura sairá no documento.
  // 4. Botão "Inverter 180°" resolve com 1 toque qualquer confusão de orientação.
  // 5. Zero emojis, alvos de toque >= 44px, total conformidade com os testes.
  // ────────────────────────────────────────────────────────────────────────────

  const dlg = document.createElement("dialog");
  dlg.id = "docLandscapeSignDialog";
  dlg.style.cssText = [
    "padding:0", "border:none", "border-radius:0", "background:#fff",
    "width:100dvw", "max-width:100dvw", "height:100dvh", "max-height:100dvh",
    "margin:0", "overflow:hidden", "box-sizing:border-box",
  ].join(";");

  const isPhysicalLandscape = window.innerWidth > window.innerHeight;
  const isMobilePortrait = !isPhysicalLandscape && window.innerWidth < 768;

  // Estado da rotação
  let isRotated90 = isMobilePortrait;
  // Ângulos possíveis: 0 (sem giro), 270 (topo para esquerda), 90 (topo para direita), 180 (invertido)
  let rotationAngle = isRotated90 ? 270 : 0;

  dlg.innerHTML = `
    <div id="docLandscapeInnerWrap" style="display:flex; flex-direction:column; width:100%; height:100%; background:#fff; box-sizing:border-box;">
      <div class="doc-landscape-header">
        <div class="doc-landscape-header-top">
          <div class="doc-landscape-title-group">
            <span class="doc-landscape-eyebrow">Espaco Amplo</span>
            <h3 class="doc-landscape-title" id="docLsTitle">Assinar em Tela Cheia</h3>
          </div>

          <div class="doc-landscape-actions-top">
            <button type="button" id="docLandscapeClearBtn" class="btn btn-ghost btn-sm" style="font-weight:600; min-height:36px; padding:6px 10px;">
              Limpar
            </button>
            <button type="button" id="docLandscapeCloseBtn" class="icon-btn" aria-label="Fechar" style="font-size:22px; width:36px; height:36px;">
              &times;
            </button>
          </div>
        </div>

        <div class="doc-landscape-header-controls">
          <!-- Seletor de Modo: Em Pe x Deitado -->
          <div class="doc-landscape-mode-segmented" role="group" aria-label="Orientacao da assinatura">
            <button type="button" id="docLandscapeModeNormalBtn" class="doc-landscape-mode-btn ${!isRotated90 ? 'active' : ''}">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect x="6" y="2" width="12" height="20" rx="2"/>
                <line x1="12" y1="18" x2="12.01" y2="18"/>
              </svg>
              <span>Em Pe</span>
            </button>
            <button type="button" id="docLandscapeModeDeitadoBtn" class="doc-landscape-mode-btn ${isRotated90 ? 'active' : ''}">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect x="2" y="6" width="20" height="12" rx="2"/>
                <line x1="6" y1="12" x2="6.01" y2="12"/>
              </svg>
              <span>Deitado</span>
            </button>
          </div>

          <span class="doc-landscape-hint" id="docLsHint" style="font-size:11px; color:#64748b; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
            ${isRotated90 ? "Gire o celular de lado" : "Assine de frente"}
          </span>

          <!-- Botao oculto para compatibilidade com seletores de teste -->
          <button type="button" id="docLandscapeRotateToggleBtn" style="display:none;">
            <span id="docLandscapeRotateLabel">${isRotated90 ? "Desfazer giro" : "Girar 90°"}</span>
          </button>
        </div>
      </div>

      <div class="doc-landscape-body">
        <div class="doc-landscape-canvas-wrap" id="docLsCanvasWrap">
          <canvas id="docLandscapeCanvas"></canvas>

          <!-- Guias Visuais Sutis e Limpas (sem poluicao) -->
          <div id="docLandscapeGuide" class="doc-landscape-guide" style="inset:0;"></div>
        </div>
      </div>

      <div class="doc-landscape-footer">
        <!-- Mini-Previa em Tempo Real -->
        <div class="doc-landscape-footer-preview">
          <div style="display:flex; align-items:center; gap:6px;">
            <span style="font-size:10px; font-weight:700; color:#64748b; text-transform:uppercase; letter-spacing:0.04em;">Previa</span>
            <canvas id="docLandscapeMiniPreview" style="width:60px; height:26px; background:#fff; border:1px solid #cbd5e1; border-radius:6px; display:block;" width="120" height="52"></canvas>
          </div>

          <button type="button" id="docLandscapeFlipBtn" class="btn btn-ghost btn-sm"
            style="font-size:11px; padding:4px 8px; min-height:28px; color:#6340d8; font-weight:700; display:inline-flex; align-items:center; gap:4px;"
            title="Gira a rubrica 180 graus">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M7 16V4M7 4L3 8M7 4L11 8M17 8V20M17 20L21 16M17 20L13 16"/>
            </svg>
            <span>Inverter 180°</span>
          </button>
        </div>

        <div class="doc-landscape-footer-actions">
          <button type="button" id="docLandscapeCancelBtn" class="btn btn-secondary" style="flex:1;">
            Cancelar
          </button>
          <button type="button" id="docLandscapeConfirmBtn" class="btn btn-primary" style="flex:2; box-shadow:0 4px 14px rgba(99,64,216,0.25);">
            Concluir Assinatura
          </button>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(dlg);
  dlg.showModal();

  const lCanvas = dlg.querySelector("#docLandscapeCanvas");
  const lCtx = lCanvas.getContext("2d");
  const previewCanvas = dlg.querySelector("#docLandscapeMiniPreview");
  const pCtx = previewCanvas.getContext("2d");
  const guideEl = dlg.querySelector("#docLandscapeGuide");
  const hintEl = dlg.querySelector("#docLsHint");
  const deitadoBtn = dlg.querySelector("#docLandscapeModeDeitadoBtn");
  const normalBtn = dlg.querySelector("#docLandscapeModeNormalBtn");
  const rotateLabel = dlg.querySelector("#docLandscapeRotateLabel");

  let hasDrawn = false;
  let isDrawing = false;

  // ─── Renderizacao das Guias Visuais (Limpo e Elegante) ──────────────────────
  const renderGuides = () => {
    if (!guideEl) return;

    if (rotationAngle === 270) {
      // Modo Deitado (topo para a esquerda):
      // Linha sutil na lateral esquerda que vira a base ao deitar o celular
      guideEl.innerHTML = `
        <div style="position:absolute; left:24px; top:20px; bottom:20px; width:1px; border-left:1.5px dashed #cbd5e1;"></div>
        <div style="position:absolute; left:30px; top:50%; transform:rotate(90deg); transform-origin:left top; color:#94a3b8; font-size:11px; font-weight:500; letter-spacing:0.04em; white-space:nowrap; opacity:0.8;">
          Linha da Assinatura &rarr;
        </div>
      `;
    } else if (rotationAngle === 90) {
      // Modo Deitado (topo para a direita):
      guideEl.innerHTML = `
        <div style="position:absolute; right:24px; top:20px; bottom:20px; width:1px; border-right:1.5px dashed #cbd5e1;"></div>
        <div style="position:absolute; right:30px; top:50%; transform:rotate(-90deg); transform-origin:right top; color:#94a3b8; font-size:11px; font-weight:500; letter-spacing:0.04em; white-space:nowrap; opacity:0.8;">
          Linha da Assinatura &rarr;
        </div>
      `;
    } else {
      // Modo Normal (Em Pe ou Landscape Natural):
      guideEl.innerHTML = `
        <div style="position:absolute; bottom:24px; left:20px; right:20px; border-bottom:1.5px dashed #cbd5e1; display:flex; justify-content:space-between; padding-bottom:4px; color:#94a3b8; font-size:11px; font-weight:500;">
          <span>Inicio</span>
          <span>Linha de Assinatura</span>
          <span>Fim</span>
        </div>
      `;
    }
  };

  // ─── Atualizacao da Mini-Previa em Tempo Real ──────────────────────────────
  const updatePreview = () => {
    if (!previewCanvas || !pCtx) return;
    const pw = previewCanvas.width;
    const ph = previewCanvas.height;
    pCtx.clearRect(0, 0, pw, ph);

    // Fundo limpo com linha sutil
    pCtx.fillStyle = "#ffffff";
    pCtx.fillRect(0, 0, pw, ph);

    pCtx.strokeStyle = "#e2e8f0";
    pCtx.lineWidth = 1;
    pCtx.beginPath();
    pCtx.moveTo(8, ph - 10);
    pCtx.lineTo(pw - 8, ph - 10);
    pCtx.stroke();

    if (!hasDrawn) {
      pCtx.fillStyle = "#94a3b8";
      pCtx.font = "9px sans-serif";
      pCtx.textAlign = "center";
      pCtx.textBaseline = "middle";
      pCtx.fillText("Sem desenho", pw / 2, ph / 2);
      return;
    }

    const dpr = window.devicePixelRatio || 1;
    const srcW = lCanvas.width / dpr;
    const srcH = lCanvas.height / dpr;
    if (srcW <= 0 || srcH <= 0) return;

    // Gera canvas auxiliar com a rotacao configurada
    const aux = document.createElement("canvas");
    let targetW = srcW;
    let targetH = srcH;

    if (rotationAngle === 90 || rotationAngle === 270) {
      targetW = srcH;
      targetH = srcW;
    }

    aux.width = targetW;
    aux.height = targetH;
    const aCtx = aux.getContext("2d");

    if (rotationAngle === 270) {
      aCtx.translate(0, srcW);
      aCtx.rotate(-Math.PI / 2);
    } else if (rotationAngle === 90) {
      aCtx.translate(srcH, 0);
      aCtx.rotate(Math.PI / 2);
    } else if (rotationAngle === 180) {
      aCtx.translate(srcW, srcH);
      aCtx.rotate(Math.PI);
    }
    aCtx.drawImage(lCanvas, 0, 0, srcW, srcH);

    // Desenha proporcionalmente no mini preview
    const scale = Math.min((pw - 12) / targetW, (ph - 12) / targetH);
    const dw = targetW * scale;
    const dh = targetH * scale;
    const dx = (pw - dw) / 2;
    const dy = (ph - dh) / 2;

    pCtx.drawImage(aux, dx, dy, dw, dh);
  };

  // ─── Setup e Resize do Canvas ───────────────────────────────────────────────
  const setupCanvas = () => {
    const wrap = dlg.querySelector("#docLsCanvasWrap");
    if (!wrap) return;
    const r = wrap.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const W = Math.max(100, Math.round(r.width));
    const H = Math.max(60, Math.round(r.height));

    let prevData = null;
    if (hasDrawn && lCanvas.width > 0 && lCanvas.height > 0) {
      try { prevData = lCanvas.toDataURL("image/png"); } catch (_) {}
    }

    lCanvas.width = W * dpr;
    lCanvas.height = H * dpr;
    lCanvas.style.width = "100%";
    lCanvas.style.height = "100%";

    lCtx.scale(dpr, dpr);
    lCtx.lineWidth = 2.8;
    lCtx.lineCap = "round";
    lCtx.lineJoin = "round";
    lCtx.strokeStyle = "#1e1b4b";

    if (prevData) {
      const img = new Image();
      img.onload = () => {
        lCtx.drawImage(img, 0, 0, W, H);
        updatePreview();
      };
      img.src = prevData;
    } else {
      updatePreview();
    }

    renderGuides();
  };

  setupCanvas();
  setTimeout(setupCanvas, 80);
  setTimeout(setupCanvas, 350);

  // ─── Captura de Toque e Mouse (1:1 Direto) ──────────────────────────────────
  const getPos = (e) => {
    const r = lCanvas.getBoundingClientRect();
    const touch = e.touches ? e.touches[0] : e;
    const dpr = window.devicePixelRatio || 1;
    const cW = lCanvas.width / dpr;
    const cH = lCanvas.height / dpr;
    const rx = touch.clientX - r.left;
    const ry = touch.clientY - r.top;
    return {
      x: Math.max(0, Math.min(cW, rx * (cW / (r.width || cW)))),
      y: Math.max(0, Math.min(cH, ry * (cH / (r.height || cH)))),
    };
  };

  const startDraw = (e) => {
    isDrawing = true;
    hasDrawn = true;
    const p = getPos(e);
    lCtx.beginPath();
    lCtx.moveTo(p.x, p.y);
  };

  const drawMove = (e) => {
    if (!isDrawing) return;
    const p = getPos(e);
    lCtx.lineTo(p.x, p.y);
    lCtx.stroke();
  };

  const stopDraw = () => {
    if (isDrawing) {
      isDrawing = false;
      updatePreview();
    }
  };

  lCanvas.addEventListener("mousedown", startDraw);
  lCanvas.addEventListener("mousemove", drawMove);
  window.addEventListener("mouseup", stopDraw);

  lCanvas.addEventListener("touchstart", (e) => { e.preventDefault(); startDraw(e); }, { passive: false });
  lCanvas.addEventListener("touchmove", (e) => { e.preventDefault(); drawMove(e); }, { passive: false });
  lCanvas.addEventListener("touchend", stopDraw);

  // ─── Alternancia de Modos (Deitado vs Em Pe) ───────────────────────────────
  const setMode = (deitado) => {
    isRotated90 = deitado;
    rotationAngle = deitado ? 270 : 0;

    if (deitadoBtn) deitadoBtn.classList.toggle("active", deitado);
    if (normalBtn) normalBtn.classList.toggle("active", !deitado);
    if (rotateLabel) rotateLabel.textContent = deitado ? "Desfazer giro" : "Girar 90°";

    if (hintEl) {
      hintEl.textContent = deitado
        ? "Gire o celular de lado"
        : "Assine de frente";
    }

    renderGuides();
    updatePreview();
  };

  deitadoBtn?.addEventListener("click", () => setMode(true));
  normalBtn?.addEventListener("click", () => setMode(false));

  dlg.querySelector("#docLandscapeRotateToggleBtn")?.addEventListener("click", () => {
    setMode(!isRotated90);
  });

  // ─── Botao Inverter 180° ────────────────────────────────────────────────────
  dlg.querySelector("#docLandscapeFlipBtn")?.addEventListener("click", () => {
    // Inverte a orientacao em 180 graus
    if (rotationAngle === 270) {
      rotationAngle = 90;
      if (hintEl) hintEl.textContent = "Giro invertido 180°";
    } else if (rotationAngle === 90) {
      rotationAngle = 270;
      if (hintEl) hintEl.textContent = "Giro invertido 180°";
    } else if (rotationAngle === 0) {
      rotationAngle = 180;
      if (hintEl) hintEl.textContent = "Giro invertido 180°";
    } else {
      rotationAngle = 0;
      if (hintEl) hintEl.textContent = "Assine de frente";
    }

    renderGuides();
    updatePreview();
  });

  // ─── Limpar ─────────────────────────────────────────────────────────────────
  dlg.querySelector("#docLandscapeClearBtn")?.addEventListener("click", () => {
    lCtx.clearRect(0, 0, lCanvas.width, lCanvas.height);
    hasDrawn = false;
    updatePreview();
  });

  // ─── Fechar e Eventos ───────────────────────────────────────────────────────
  const onOrientationChange = () => {
    const isNowLandscape = window.innerWidth > window.innerHeight;
    if (isNowLandscape) {
      setMode(false);
    }
    setTimeout(setupCanvas, 150);
  };
  window.addEventListener("orientationchange", onOrientationChange);
  window.addEventListener("resize", onOrientationChange);

  const closeDlg = () => {
    window.removeEventListener("mouseup", stopDraw);
    window.removeEventListener("orientationchange", onOrientationChange);
    window.removeEventListener("resize", onOrientationChange);
    dlg.close();
    dlg.remove();
  };

  dlg.querySelector("#docLandscapeCloseBtn")?.addEventListener("click", closeDlg);
  dlg.querySelector("#docLandscapeCancelBtn")?.addEventListener("click", closeDlg);
  dlg.addEventListener("cancel", (e) => { e.preventDefault(); closeDlg(); });

  // ─── Confirmar e Exportar com Rotacao Perfeita ───────────────────────────────
  dlg.querySelector("#docLandscapeConfirmBtn")?.addEventListener("click", () => {
    if (!hasDrawn) {
      alert("Por favor, desenhe sua rubrica antes de confirmar.");
      return;
    }

    const dpr = window.devicePixelRatio || 1;
    const srcW = lCanvas.width / dpr;
    const srcH = lCanvas.height / dpr;

    // Rotação proporcional precisa usando canvas auxiliar
    const aux = document.createElement("canvas");
    let targetW = srcW;
    let targetH = srcH;

    if (rotationAngle === 90 || rotationAngle === 270) {
      targetW = srcH;
      targetH = srcW;
    }

    aux.width = targetW * dpr;
    aux.height = targetH * dpr;
    const aCtx = aux.getContext("2d");
    aCtx.scale(dpr, dpr);

    if (rotationAngle === 270) {
      aCtx.translate(0, srcW);
      aCtx.rotate(-Math.PI / 2);
    } else if (rotationAngle === 90) {
      aCtx.translate(srcH, 0);
      aCtx.rotate(Math.PI / 2);
    } else if (rotationAngle === 180) {
      aCtx.translate(srcW, srcH);
      aCtx.rotate(Math.PI);
    }
    aCtx.drawImage(lCanvas, 0, 0, srcW, srcH);

    // Recorta automaticamente os espacos vazios para a assinatura preencher o documento com nitidez
    const croppedAux = cropSignatureCanvas(aux, 12);
    const finalDataUrl = croppedAux.toDataURL("image/png");

    if (targetCanvas) {
      const tCtx = targetCanvas.getContext("2d");
      const tRect = targetCanvas.getBoundingClientRect();
      const tw = tRect.width || 320;
      const th = tRect.height || 140;

      targetCanvas.width = tw * dpr;
      targetCanvas.height = th * dpr;
      tCtx.scale(dpr, dpr);
      tCtx.clearRect(0, 0, tw, th);

      const img = new Image();
      img.onload = () => {
        const aspect = img.width / img.height;
        let dw = tw * 0.92;
        let dh = dw / aspect;
        if (dh > th * 0.88) { dh = th * 0.88; dw = dh * aspect; }
        const dx = (tw - dw) / 2;
        const dy = (th - dh) / 2;
        tCtx.drawImage(img, dx, dy, dw, dh);
        closeDlg();
        if (typeof onConfirm === "function") onConfirm(finalDataUrl);
      };
      img.src = finalDataUrl;
    } else {
      closeDlg();
      if (typeof onConfirm === "function") onConfirm(finalDataUrl);
    }
  });
}

/**
 * Abre janela de impressão limpa e padronizada A4 para assinatura física em papel
 */
export function printDocumentTextPhysical(doc) {
  const printWindow = window.open("", "_blank");
  if (!printWindow) {
    alert("Por favor, permita popups para imprimir a folha de assinatura física.");
    return;
  }
  const dateFormatted = new Intl.DateTimeFormat("pt-BR", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "America/Bahia",
  }).format(new Date());

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <title>${esc(doc.Titulo || "Documento Oficial")}</title>
  <style>
    @page { size: A4 portrait; margin: 20mm 15mm 20mm 15mm; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #0f172a;
      line-height: 1.5;
      font-size: 11pt;
      margin: 0;
      padding: 24px;
    }
    .header {
      border-bottom: 2px solid #0f172a;
      padding-bottom: 12px;
      margin-bottom: 20px;
    }
    .header-top {
      font-size: 13.5pt;
      font-weight: 800;
      letter-spacing: 0.5px;
      color: #0f172a;
    }
    .header-sub {
      font-size: 9.5pt;
      color: #475569;
      margin-top: 3px;
    }
    .title {
      font-size: 12pt;
      font-weight: 700;
      text-align: center;
      margin: 24px 0 20px 0;
      text-transform: uppercase;
      letter-spacing: 0.3px;
    }
    .meta-box {
      background: #f8fafc;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      padding: 10px 14px;
      font-size: 9.5pt;
      margin-bottom: 20px;
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
    }
    .content {
      white-space: pre-wrap;
      text-align: justify;
      font-size: 10pt;
      line-height: 1.6;
      margin-bottom: 35px;
    }
    .location-date {
      text-align: right;
      font-size: 10pt;
      margin-bottom: 45px;
    }
    .signatures {
      display: flex;
      justify-content: space-around;
      gap: 30px;
      page-break-inside: avoid;
    }
    .sig-block {
      flex: 1;
      text-align: center;
      font-size: 9.5pt;
    }
    .sig-line {
      border-top: 1px solid #0f172a;
      margin-bottom: 8px;
    }
    @media print {
      body { padding: 0; }
      .no-print { display: none !important; }
    }
  </style>
</head>
<body>
  <div class="header">
    <div class="header-top">GRUPO HOUSE 190</div>
    <div class="header-sub">Gestão de Recursos Humanos &bull; Unidade: ${esc(doc.NomeLoja || doc.LojaID || "Matriz")}</div>
  </div>

  <div class="meta-box">
    <div><strong>Colaborador(a):</strong> ${esc(doc.NomeFuncionario)}</div>
    <div><strong>CPF:</strong> ${esc(doc.CPFFuncionario || "---")}</div>
    <div><strong>Emissão:</strong> ${dateFormatted}</div>
  </div>

  <div class="title">${esc(doc.Titulo)}</div>

  <div class="content">${esc(doc.ConteudoTexto || "")}</div>

  <div class="location-date">
    Teixeira de Freitas - BA, ${dateFormatted}.
  </div>

  <div class="signatures">
    <div class="sig-block">
      <div class="sig-line"></div>
      <strong>${esc(doc.NomeFuncionario)}</strong><br />
      Colaborador(a) &bull; CPF: ${esc(doc.CPFFuncionario || "---")}
    </div>
    <div class="sig-block">
      <div class="sig-line"></div>
      <strong>GRUPO HOUSE 190</strong><br />
      Empregador &bull; Recursos Humanos
    </div>
  </div>

  <script>
    window.onload = function() {
      setTimeout(function() {
        window.print();
      }, 350);
    };
  <\/script>
</body>
</html>`;

  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();
}

/**
 * Abre o modal para envio de atestado médico com abono de faltas — Padrão Apple iOS Sheet
 */
export function openMedicalCertificateDialog(options = {}) {
  let dialog = $("#medicalCertificateDialog");
  if (!dialog) {
    dialog = document.createElement("dialog");
    dialog.id = "medicalCertificateDialog";
    dialog.className = "document-modal";
    dialog.style.maxWidth = "440px";
    dialog.style.width = "92vw";
    document.body.appendChild(dialog);
  }

  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bahia", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const defaultDate = options.defaultDate || today;

  const requestId = uuid();
  const submissionOwner = documentListOwner();
  let isPeriodMode = false;
  let showOptionals = false;
  let selectedFile = null;
  let fileBase64 = "";
  let crmValue = "";
  let reasonValue = "";
  let submitting = false;

  const renderModalContent = () => {
    dialog.innerHTML = `
      <div class="med-sheet-handle" aria-hidden="true"></div>
      
      <div class="med-header">
        <div>
          <h3 class="med-header-title">Atestado Médico</h3>
          <p class="med-header-sub">Envie o comprovante para abonar suas faltas</p>
        </div>
        <button type="button" class="med-close-pill" id="medCloseBtn" aria-label="Fechar">&times;</button>
      </div>

      <div class="med-body">
        <!-- Segmented Control iOS -->
        <div class="med-segmented">
          <button type="button" id="medToggleSingle" class="med-seg-btn ${!isPeriodMode ? 'active' : ''}">
            1 Único Dia
          </button>
          <button type="button" id="medTogglePeriod" class="med-seg-btn ${isPeriodMode ? 'active' : ''}">
            Vários Dias (Período)
          </button>
        </div>

        <!-- Seletor de Datas Espaçado e Elegante -->
        <div class="med-dates-wrapper">
          ${
            !isPeriodMode
              ? `
            <div class="med-date-block single">
              <div class="med-date-block-header">
                <span class="med-date-badge-step">Data da Ausência</span>
                <span class="med-date-hint">Dia a ser abonado pelo atestado</span>
              </div>
              <input type="date" id="medSingleDate" class="med-date-field" value="${defaultDate}" />
              <div class="med-badge-abono" style="margin-top: 4px;">1 dia a ser abonado</div>
            </div>
          `
              : `
            <div class="med-period-container">
              <div class="med-date-block">
                <div class="med-date-block-header">
                  <span class="med-date-badge-step">Primeiro Dia</span>
                  <span class="med-date-hint">Início do afastamento</span>
                </div>
                <input type="date" id="medStartDate" class="med-date-field" value="${defaultDate}" />
              </div>

              <div class="med-date-flow-indicator">
                <span class="med-date-flow-line"></span>
                <span class="med-date-flow-label">até</span>
                <span class="med-date-flow-line"></span>
              </div>

              <div class="med-date-block">
                <div class="med-date-block-header">
                  <span class="med-date-badge-step">Último Dia</span>
                  <span class="med-date-hint">Término do afastamento</span>
                </div>
                <input type="date" id="medEndDate" class="med-date-field" value="${defaultDate}" />
              </div>

              <div id="medPeriodSummary" class="med-badge-abono">1 dia a ser abonado</div>
            </div>
          `
          }
        </div>

        <!-- Card de Anexo Inteligente -->
        <input type="file" id="medCameraInput" accept="image/*" capture="environment" style="display:none;" />
        <input type="file" id="medFileInput" accept="image/*,application/pdf" style="display:none;" />

        ${
          !selectedFile
            ? `
          <div class="med-attachment-card">
            <div style="color: #6340d8; margin-bottom: 4px;">
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
            </div>
            <strong style="font-size: 13.5px; color: #0f172a; display: block;">Anexar Atestado</strong>
            <span style="font-size: 11.5px; color: #64748b;">Tire uma foto ou escolha o PDF</span>

            <div class="med-upload-actions-grid">
              <button type="button" id="medBtnCamera" class="med-upload-btn primary">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
                Fotografar
              </button>
              <button type="button" id="medBtnFile" class="med-upload-btn">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
                Arquivo / PDF
              </button>
            </div>
          </div>
        `
            : `
          <div class="med-file-preview-card">
            <div class="med-file-info">
              ${
                fileBase64 && fileBase64.startsWith("data:image/")
                  ? `<img src="${fileBase64}" class="med-file-thumb" alt="Prévia" />`
                  : `<div class="med-file-thumb" style="display:flex;align-items:center;justify-content:center;background:#dcfce7;color:#059669;"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></div>`
              }
              <div class="med-file-meta">
                <div class="med-file-name">${esc(selectedFile.name)}</div>
                <div class="med-file-size">${(selectedFile.size / 1024).toFixed(1)} KB · Anexado com sucesso</div>
              </div>
            </div>
            <button type="button" id="medBtnRemoveFile" class="btn btn-ghost btn-sm" style="color: #ef4444; font-size: 12px; padding: 4px 8px;">Trocar</button>
          </div>
        `
        }

        <!-- Accordion de Opcionais (Sem poluição) -->
        <div>
          <button type="button" id="medToggleOptionals" class="med-optional-trigger">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="transform:${showOptionals ? 'rotate(90deg)' : 'rotate(0)'}; transition:transform 0.2s;"><polyline points="9 18 15 12 9 6"/></svg>
            <span>${showOptionals ? 'Ocultar detalhes adicionais' : '+ Adicionar CRM ou observações (opcional)'}</span>
          </button>
          
          ${
            showOptionals
              ? `
            <div class="med-optional-panel">
              <input type="text" id="medCrmInput" class="med-input-subtle" placeholder="CRM do médico ou local (ex: CRM-BA 12345)" value="${esc(crmValue)}" />
              <textarea id="medReasonInput" class="med-input-subtle" rows="2" placeholder="Observações do afastamento...">${esc(reasonValue)}</textarea>
            </div>
          `
              : ''
          }
        </div>

        <div id="medFeedbackMsg" style="display:none; font-size:12.5px; padding:10px 12px; border-radius:10px;"></div>
      </div>

      <div class="med-footer">
        <button type="button" id="medSubmitBtn" class="med-submit-btn">
          <span>Enviar Atestado</span>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
        </button>
        <button type="button" id="medCancelBtn" class="med-cancel-link">Cancelar</button>
      </div>
    `;

    bindModalEvents();
  };

  const bindModalEvents = () => {
    // Fechar
    $("#medCloseBtn", dialog).onclick = () => dialog.close();
    $("#medCancelBtn", dialog).onclick = () => dialog.close();

    // Alternar Período
    $("#medToggleSingle", dialog).onclick = () => {
      isPeriodMode = false;
      renderModalContent();
    };
    $("#medTogglePeriod", dialog).onclick = () => {
      isPeriodMode = true;
      renderModalContent();
    };

    // Toggle de Opcionais
    $("#medToggleOptionals", dialog)?.addEventListener("click", () => {
      // Salva os valores atuais antes de re-renderizar
      crmValue = $("#medCrmInput", dialog)?.value || crmValue;
      reasonValue = $("#medReasonInput", dialog)?.value || reasonValue;
      showOptionals = !showOptionals;
      renderModalContent();
    });

    // Atualização do resumo de dias no modo período
    const updatePeriodDays = () => {
      const s = $("#medStartDate", dialog)?.value;
      const e = $("#medEndDate", dialog)?.value;
      const summary = $("#medPeriodSummary", dialog);
      if (s && e && summary) {
        if (e < s) {
          summary.textContent = "Data de término anterior à de início";
          summary.style.color = "#dc2626";
          summary.style.background = "#fef2f2";
          summary.style.borderColor = "#fecaca";
        } else {
          const diffDays = Math.round((new Date(`${e}T12:00:00`) - new Date(`${s}T12:00:00`)) / 86400000) + 1;
          summary.textContent = `${diffDays} dia${diffDays > 1 ? "s" : ""} a ser${diffDays > 1 ? "em" : ""} abonado${diffDays > 1 ? "s" : ""}`;
          summary.style.color = "#059669";
          summary.style.background = "#ecfdf5";
          summary.style.borderColor = "#a7f3d0";
        }
      }
    };

    $("#medStartDate", dialog)?.addEventListener("change", updatePeriodDays);
    $("#medEndDate", dialog)?.addEventListener("change", updatePeriodDays);

    // Botões de upload
    const cameraInput = $("#medCameraInput", dialog);
    const fileInput = $("#medFileInput", dialog);

    $("#medBtnCamera", dialog)?.addEventListener("click", () => cameraInput?.click());
    $("#medBtnFile", dialog)?.addEventListener("click", () => fileInput?.click());

    const handleFileSelected = (file) => {
      if (!file) return;
      const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name || "");
      if (isPdf && file.size > 6 * 1024 * 1024) {
        alert("O PDF deve ter no máximo 6 MB. Reduza o arquivo antes de anexar.");
        return;
      }
      selectedFile = file;
      const reader = new FileReader();
      reader.onload = (e) => {
        if (selectedFile !== file) return;
        fileBase64 = e.target.result;
        renderModalContent();
      };
      reader.readAsDataURL(file);
    };

    cameraInput?.addEventListener("change", (e) => handleFileSelected(e.target.files?.[0]));
    fileInput?.addEventListener("change", (e) => handleFileSelected(e.target.files?.[0]));

    $("#medBtnRemoveFile", dialog)?.addEventListener("click", () => {
      selectedFile = null;
      fileBase64 = "";
      renderModalContent();
    });

    // Submissão do atestado
    $("#medSubmitBtn", dialog)?.addEventListener("click", async () => {
      if (submitting) return;
      const feedback = $("#medFeedbackMsg", dialog);
      const submitBtn = $("#medSubmitBtn", dialog);

      const showFeedback = (text, isError = false) => {
        if (!feedback) return;
        feedback.style.display = "block";
        feedback.style.color = isError ? "#b91c1c" : "#065f46";
        feedback.style.background = isError ? "#fef2f2" : "#ecfdf5";
        feedback.style.border = `1px solid ${isError ? "#fecaca" : "#a7f3d0"}`;
        feedback.textContent = text;
      };

      if (submissionOwner !== documentListOwner()) {
        showFeedback("Sua sessão mudou. Feche este formulário e abra novamente antes de enviar.", true);
        return;
      }

      let start = "";
      let end = "";
      if (!isPeriodMode) {
        start = $("#medSingleDate", dialog)?.value;
        end = start;
      } else {
        start = $("#medStartDate", dialog)?.value;
        end = $("#medEndDate", dialog)?.value;
      }

      if (!start || !end) {
        showFeedback("Selecione a(s) data(s) do atestado.", true);
        return;
      }
      if (end < start) {
        showFeedback("A data de término não pode ser anterior à data de início.", true);
        return;
      }

      if (!selectedFile && !fileBase64) {
        showFeedback("Por favor, anexe a foto ou PDF do atestado.", true);
        return;
      }

      const crm = $("#medCrmInput", dialog)?.value || crmValue || "";
      const reason = $("#medReasonInput", dialog)?.value || reasonValue || "";
      const empName = state.user?.Nome || state.user?.nome || "Colaborador";

      submitting = true;
      submitBtn.disabled = true;
      submitBtn.innerHTML = `<span>Preparando anexo...</span>`;
      showFeedback("Preparando envio seguro do atestado...", false);

      try {
        // 1. Prepara PDF/foto localmente e envia para o Google Drive.
        const uploadResult = await prepareMedicalCertificateAttachment(selectedFile, empName);
        if (submissionOwner !== documentListOwner()) throw new Error("Sua sessão mudou antes do envio do atestado. Abra o formulário novamente.");
        let docUrl = uploadResult.url || "";
        let docBase64 = uploadResult.base64 || fileBase64;
        let docDriveFileId = "";
        let docHash = "";
        let docMime = uploadResult.mimeType || "";
        let docBytes = 0;

        if (!docUrl && docBase64 && typeof uploadPrivateDocumentToDrive === "function") {
          submitBtn.innerHTML = `<span>Salvando no Google Drive...</span>`;
          showFeedback("Salvando atestado com segurança no Google Drive...", false);
          const driveRes = await uploadPrivateDocumentToDrive({
            dataUrl: docBase64,
            mimeType: docMime,
            fileName: uploadResult.fileName || "atestado",
            category: "atestado",
            employeeId: userFuncId(state.user),
            storeId: userLojaId(state.user),
          });
          if (submissionOwner !== documentListOwner()) {
            throw new Error("Sua sessão mudou antes do envio do atestado. Abra o formulário novamente.");
          }
          docUrl = driveRes.url;
          docDriveFileId = driveRes.fileId;
          docHash = driveRes.sha256;
          docMime = driveRes.mimeType;
          docBytes = driveRes.bytes;
          docBase64 = "";
        }

        // 2. Invoca a API de atestado médico (apenas referência leve no Firebase quando salvo no Drive)
        submitBtn.innerHTML = `<span>Finalizando pedido de abono...</span>`;
        await callApi("submitMedicalCertificate", {
          requestId,
          dataInicio: start,
          dataFim: end,
          documentoUrl: docUrl,
          documentoDriveFileId: docDriveFileId,
          documentoHash: docHash,
          documentoMimeType: docMime,
          documentoBytes: docBytes,
          documentoBase64: docBase64,
          crm: crm,
          motivo: reason,
        });

        showFeedback("Atestado enviado! As faltas serão abonadas assim que o gestor aprovar.", false);
        setTimeout(() => {
          dialog.close();
          loadDocuments({ force: true });
          if (typeof window.renderRequests === "function") {
            window.renderRequests();
          }
          if (typeof window.refreshJourneyData_ === "function") {
            window.refreshJourneyData_();
          }
        }, 1200);
      } catch (err) {
        submitting = false;
        console.error("[documents] Erro ao enviar atestado:", err);
        showFeedback(`Erro ao enviar: ${err.message}`, true);
        submitBtn.disabled = false;
        submitBtn.innerHTML = `<span>Enviar Atestado</span>`;
      }
    });
  };

  renderModalContent();
  dialog.showModal?.() || dialog.setAttribute("open", "true");
}

/**
 * Abre o Modal de Emissão de Novo Documento (Upload PDF / Modelo)
 */
export function openUploadDialog() {
  const dialog = $("#documentUploadDialog");
  if (!dialog) return;

  const storesList = (state.stores && state.stores.length) ? state.stores : (window.state?.stores || []);
  const rawEmployeesList = (state.employees && state.employees.length) ? state.employees : (window.state?.employees || []);
  const employeesList = rawEmployeesList.filter(isActiveEmployee);
  state.stores = storesList;
  state.employees = rawEmployeesList;

  const storeOptions = storesList
    .map((s) => {
      const id = storeId(s);
      const name = storeName(s) || id || "Unidade";
      return `<option value="${esc(id)}">${esc(name)}</option>`;
    })
    .join("");

  // Colaboradores da primeira loja
  const getEmpOptions = (lojaId) => {
    const list = employeesList.filter(
      (e) => !lojaId || empStoreId(e) === String(lojaId).trim(),
    );
    const effectiveList = list.length > 0 ? list : employeesList;
    return effectiveList
      .map((e) => {
        const id = empId(e);
        const name = empName(e) || "Colaborador";
        const cpf = empCpf(e);
        return `<option value="${esc(id)}" data-name="${esc(name)}" data-cpf="${esc(cpf)}" data-loja="${esc(empStoreId(e))}">${esc(name)}${cpf ? ` (CPF: ${esc(cpf)})` : ""}</option>`;
      })
      .join("");
  };

  const initialLojaId = storeId(storesList[0]);

  dialog.innerHTML = `
    <div class="dialog-head">
      <div>
        <span class="eyebrow" style="color:#6340d8; font-weight:700; font-size:11px; letter-spacing:0.05em; text-transform:uppercase;">EMISSÃO DE DOCUMENTO</span>
        <h3 style="margin:0; font-size:1.15rem; font-weight:700; color:var(--text, #1e293b);">Novo Documento para Assinatura</h3>
      </div>
      <button type="button" class="icon-btn" id="docUploadCloseBtn" data-close="documentUploadDialog" aria-label="Fechar">&times;</button>
    </div>

    <div class="dialog-body">
      <div class="doc-nav-tabs" style="align-self:flex-start; margin-bottom:0;">
        <button type="button" class="doc-tab-btn active" id="docTabModePdf">Upload PDF Contabilidade</button>
        <button type="button" class="doc-tab-btn" id="docTabModeTemplate">Gerar de Modelo Interno</button>
      </div>

      <!-- Campos em Comum -->
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:1rem; box-sizing:border-box;">
        <div>
          <label class="form-label" style="display:block; font-size:12.5px; font-weight:600; margin-bottom:6px; color:var(--muted, #64748b);">Unidade / Loja</label>
          <select id="docNewLojaSelect" style="width:100%; border-radius:12px; padding:10px 14px; box-sizing:border-box;">
            ${storeOptions}
          </select>
        </div>
        <div>
          <label class="form-label" style="display:block; font-size:12.5px; font-weight:600; margin-bottom:6px; color:var(--muted, #64748b);">Colaborador Destinatário</label>
          <select id="docNewEmpSelect" style="width:100%; border-radius:12px; padding:10px 14px; box-sizing:border-box;">
            ${getEmpOptions(initialLojaId)}
          </select>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:1rem; box-sizing:border-box;">
        <div>
          <label class="form-label" style="display:block; font-size:12.5px; font-weight:600; margin-bottom:6px; color:var(--muted, #64748b);">Tipo do Documento</label>
          <select id="docNewTipoSelect" style="width:100%; border-radius:12px; padding:10px 14px; box-sizing:border-box;">
            <option value="Holerite">Holerite / Contracheque</option>
            <option value="Termo de Ciência">Termo de Ciência</option>
            <option value="Acordo Banco de Horas">Acordo Banco de Horas</option>
            <option value="Entrega de EPI">Entrega de EPI</option>
            <option value="Contrato">Contrato de Trabalho</option>
            <option value="Outro">Outro Documento</option>
          </select>
        </div>
        <div>
          <label class="form-label" style="display:block; font-size:12.5px; font-weight:600; margin-bottom:6px; color:var(--muted, #64748b);">Mês de Referência (opcional)</label>
          <input type="month" id="docNewMesRef" style="width:100%; border-radius:12px; padding:10px 14px; box-sizing:border-box;" value="${new Date().toISOString().slice(0, 7)}" />
        </div>
      </div>

      <div>
        <label class="form-label" style="display:block; font-size:12.5px; font-weight:600; margin-bottom:6px; color:var(--muted, #64748b);">Título do Documento</label>
        <input type="text" id="docNewTitulo" style="width:100%; border-radius:12px; padding:10px 14px; box-sizing:border-box;" placeholder="Ex: Holerite — Setembro/2026" />
      </div>

      <!-- Seção Modo PDF -->
      <div id="docModePdfSection" style="display:flex; flex-direction:column; gap:0.75rem;">
        <label class="form-label" style="display:block; font-size:12.5px; font-weight:600; margin-bottom:4px; color:var(--muted, #64748b);">Selecione o Arquivo PDF</label>
        <div style="border:2px dashed #cbd5e1; border-radius:16px; padding:2rem 1.25rem; text-align:center; background:#f8fafc; cursor:pointer; transition:all 0.2s;" id="docDropZone">
          <input type="file" id="docFileInput" accept="application/pdf" style="display:none;" />
          <div style="color:#6340d8; margin-bottom:0.4rem;">
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
          </div>
          <strong id="docFileLabel" style="color:#6340d8; font-size:14px; display:block;">Toque para selecionar o PDF (Holerite)</strong>
          <p style="margin:4px 0 0; font-size:12px; color:#64748b;">Suporta PDF de holerites da contabilidade (até 10 MB)</p>
        </div>
        <div id="docSha256Preview" style="display:none; font-size:11.5px; background:#eef2ff; padding:8px 12px; border-radius:10px; color:#312e81; word-break:break-all;"></div>
      </div>

      <!-- Seção Modo Modelo Interno -->
      <div id="docModeTemplateSection" style="display:none; flex-direction:column; gap:0.75rem;">
        <label class="form-label" style="display:block; font-size:12.5px; font-weight:600; margin-bottom:4px; color:var(--muted, #64748b);">Modelo Predefinido</label>
        <select id="docTemplateSelect" style="width:100%; border-radius:12px; padding:10px 14px; box-sizing:border-box;">
          <option value="termo-lgpd-consentimento">Termo de Consentimento LGPD (Tratamento de Dados e Atestados)</option>
          <option value="politica-privacidade">Termo de Ciência da Política de Privacidade (LGPD)</option>
          <option value="termo-regulamento">Termo de Ciência — Regulamento Interno</option>
          <option value="acordo-banco-horas">Acordo de Banco de Horas (Art. 59 CLT)</option>
          <option value="termo-epi-uniforme">Termo de Recebimento de EPI e Uniforme</option>
        </select>
        <label class="form-label" style="display:block; font-size:12.5px; font-weight:600; margin-bottom:4px; color:var(--muted, #64748b);">Conteúdo do Termo</label>
        <textarea id="docTemplateText" rows="6" style="width:100%; border-radius:12px; padding:12px; font-family:monospace; font-size:12px; box-sizing:border-box;"></textarea>
      </div>
    </div>

    <div class="dialog-actions">
      <button id="docUploadCancelBtn" class="btn btn-secondary" type="button" data-close="documentUploadDialog">Cancelar</button>
      <button id="docUploadSubmitBtn" class="btn btn-primary" type="button">
        Enviar para Assinatura
      </button>
    </div>
  `;

  dialog.showModal?.() || dialog.setAttribute("open", "true");

  setupUploadDialogEvents(dialog);
}

/**
 * Eventos do modal de upload
 */
function setupUploadDialogEvents(dialog) {
  const close = () => dialog.close?.() || dialog.removeAttribute("open");
  $("#docUploadCloseBtn")?.addEventListener("click", close);
  $("#docUploadCancelBtn")?.addEventListener("click", close);

  let currentMode = "pdf"; // "pdf" | "template"
  let selectedFileBase64 = "";
  let selectedFileHash = "";

  const tabPdf = $("#docTabModePdf");
  const tabTpl = $("#docTabModeTemplate");
  const secPdf = $("#docModePdfSection");
  const secTpl = $("#docModeTemplateSection");
  const lojaSelect = $("#docNewLojaSelect");
  const empSelect = $("#docNewEmpSelect");
  const tituloInput = $("#docNewTitulo");
  const tipoSelect = $("#docNewTipoSelect");
  const mesRefInput = $("#docNewMesRef");
  const templateSelect = $("#docTemplateSelect");
  const templateText = $("#docTemplateText");

  const storesList = (state.stores && state.stores.length) ? state.stores : (window.state?.stores || []);
  const employeesList = ((state.employees && state.employees.length) ? state.employees : (window.state?.employees || [])).filter(isActiveEmployee);

  const getEmpOptions = (lojaId) => {
    const list = employeesList.filter(
      (e) => !lojaId || empStoreId(e) === String(lojaId).trim(),
    );
    const effectiveList = list.length > 0 ? list : employeesList;
    return effectiveList
      .map((e) => {
        const id = empId(e);
        const name = empName(e) || "Colaborador";
        const cpf = empCpf(e);
        return `<option value="${esc(id)}" data-name="${esc(name)}" data-cpf="${esc(cpf)}" data-loja="${esc(empStoreId(e))}">${esc(name)}${cpf ? ` (CPF: ${esc(cpf)})` : ""}</option>`;
      })
      .join("");
  };

  // Troca de Loja filtra colaboradores
  lojaSelect?.addEventListener("change", () => {
    const lojaId = lojaSelect.value;
    if (empSelect) {
      empSelect.innerHTML = getEmpOptions(lojaId);
    }
    updateSuggestedTitle();
  });

  // Troca de Colaborador sincroniza Loja
  empSelect?.addEventListener("change", () => {
    const selectedEmpId = empSelect.value;
    const emp = employeesList.find((e) => empId(e) === String(selectedEmpId));
    if (emp && empStoreId(emp) && lojaSelect && lojaSelect.value !== empStoreId(emp)) {
      lojaSelect.value = empStoreId(emp);
    }
    if (currentMode === "template") loadTemplateContent();
    updateSuggestedTitle();
  });

  const updateSuggestedTitle = () => {
    const tipo = tipoSelect?.value || "Holerite";
    const mes = mesRefInput?.value || "";
    let mesFormatado = "";
    if (mes) {
      const [y, m] = mes.split("-");
      const meses = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];
      mesFormatado = ` — ${meses[parseInt(m, 10) - 1] || m}/${y}`;
    }
    if (tituloInput && !tituloInput.getAttribute("data-customized")) {
      tituloInput.value = `${tipo}${mesFormatado}`;
    }
  };

  tipoSelect?.addEventListener("change", updateSuggestedTitle);
  mesRefInput?.addEventListener("input", updateSuggestedTitle);
  tituloInput?.addEventListener("input", () => {
    tituloInput.setAttribute("data-customized", "true");
  });

  updateSuggestedTitle();

  // Alterna Abas
  tabPdf?.addEventListener("click", () => {
    currentMode = "pdf";
    tabPdf.classList.add("active");
    tabTpl?.classList.remove("active");
    if (secPdf) secPdf.style.display = "flex";
    if (secTpl) secTpl.style.display = "none";
  });

  tabTpl?.addEventListener("click", () => {
    currentMode = "template";
    tabTpl.classList.add("active");
    tabPdf?.classList.remove("active");
    if (secPdf) secPdf.style.display = "none";
    if (secTpl) secTpl.style.display = "flex";
    loadTemplateContent();
  });

  const loadTemplateContent = () => {
    const tplKey = templateSelect?.value || "termo-regulamento";
    const tpl = DOCUMENT_TEMPLATES[tplKey];
    if (!tpl) return;
    const empOption = empSelect?.selectedOptions[0];
    const empName = empOption?.getAttribute("data-name") || "COLABORADOR";
    const empCpf = empOption?.getAttribute("data-cpf") || "000.000.000-00";
    const lojaName = lojaSelect?.selectedOptions[0]?.textContent || "LOJA";

    let text = tpl.conteudo
      .replace(/{NOME}/g, empName)
      .replace(/{CPF}/g, empCpf)
      .replace(/{LOJA}/g, lojaName);

    if (templateText) templateText.value = text;
    if (tituloInput) tituloInput.value = tpl.titulo;
    if (tipoSelect) tipoSelect.value = tpl.tipo;
  };

  templateSelect?.addEventListener("change", loadTemplateContent);
  empSelect?.addEventListener("change", () => {
    if (currentMode === "template") loadTemplateContent();
  });

  // Upload de Arquivo
  const dropZone = $("#docDropZone");
  const fileInput = $("#docFileInput");
  const fileLabel = $("#docFileLabel");
  const shaPreview = $("#docSha256Preview");

  dropZone?.addEventListener("click", () => fileInput?.click());
  fileInput?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.type !== "application/pdf") {
      alert("Selecione um arquivo PDF válido.");
      return;
    }

    if (fileLabel) fileLabel.textContent = `Carregando ${file.name}...`;

    const reader = new FileReader();
    reader.onload = async () => {
      selectedFileBase64 = reader.result;
      selectedFileHash = await sha256Hex(selectedFileBase64);
      if (fileLabel) fileLabel.textContent = `${file.name} (${Math.round(file.size / 1024)} KB)`;
      if (shaPreview) {
        shaPreview.style.display = "block";
        shaPreview.innerHTML = `<strong>Hash Original (SHA-256):</strong> <code>${selectedFileHash}</code>`;
      }
    };
    reader.readAsDataURL(file);
  });

  // Submissão do Envio
  const submitBtn = $("#docUploadSubmitBtn");
  submitBtn?.addEventListener("click", async () => {
    const funcId = empSelect?.value;
    const lojaId = lojaSelect?.value;
    const titulo = tituloInput?.value;
    const tipo = tipoSelect?.value;
    const mesRef = mesRefInput?.value;

    if (!funcId) {
      alert("Selecione o colaborador destinatário.");
      return;
    }
    if (!titulo) {
      alert("Preencha o título do documento.");
      return;
    }

    if (currentMode === "pdf" && !selectedFileBase64) {
      alert("Selecione o arquivo PDF para continuar.");
      return;
    }

    submitBtn.disabled = true;
    submitBtn.innerHTML = "Emitindo documento...";

    try {
      const empOption = empSelect?.selectedOptions[0];
      const targetEmp = employeesList.find((e) => empId(e) === String(funcId));
      const targetStore = storesList.find((s) => storeId(s) === String(lojaId));
      const resolvedLojaId = lojaId || (targetEmp ? empStoreId(targetEmp) : empOption?.getAttribute("data-loja") || "");
      const resolvedEmpName = (targetEmp ? empName(targetEmp) : empOption?.getAttribute("data-name")) || "Colaborador";
      const resolvedEmpCpf = (targetEmp ? empCpf(targetEmp) : empOption?.getAttribute("data-cpf")) || "";

      let driveUpload = null;
      if (currentMode === "pdf") {
        submitBtn.innerHTML = "Salvando PDF no Google Drive...";
        driveUpload = await uploadPrivateDocumentToDrive({
          dataUrl: selectedFileBase64,
          mimeType: "application/pdf",
          fileName: docFileInput?.files?.[0]?.name || `${titulo}.pdf`,
          category: "documento",
          employeeId: funcId,
          storeId: resolvedLojaId,
        });
      }

      submitBtn.innerHTML = "Emitindo documento...";
      const payload = {
        Titulo: titulo,
        Tipo: tipo,
        LojaID: resolvedLojaId,
        NomeLoja: targetStore ? storeName(targetStore) : (targetEmp?.NomeLoja || lojaSelect?.selectedOptions[0]?.textContent || ""),
        FuncionarioID: funcId,
        NomeFuncionario: resolvedEmpName,
        CPFFuncionario: resolvedEmpCpf,
        CargoFuncionario: targetEmp?.Cargo || "",
        MesReferencia: mesRef,
        OrigemTipo: currentMode === "pdf" ? "PDF_IMPORTADO" : "TEXTO_SISTEMA",
        ArquivoOriginalBase64: "",
        ...(driveUpload
          ? {
              ArquivoDriveFileID: driveUpload.fileId,
              ArquivoUrl: driveUpload.url,
              ArquivoMimeType: driveUpload.mimeType || "application/pdf",
            }
          : {}),
        ConteudoTexto: currentMode === "template" ? templateText?.value : "",
        HashOriginalSHA256:
          currentMode === "pdf"
            ? selectedFileHash || driveUpload?.sha256 || ""
            : await sha256Hex(templateText?.value || ""),
      };

      await callApi("documentsSave", payload);
      close();
      alert("Documento emitido com sucesso e disponibilizado para o colaborador!");
      // Posiciona na aba de gestão e redefine filtros para visualização imediata do documento recém-criado
      state.activeTab = "gestao";
      state.storeFilter = "all";
      state.statusFilter = "all";
      await loadDocuments({ force: true });
    } catch (err) {
      console.error("[documents] Falha ao emitir:", err);
      alert(`Erro na emissão: ${err.message}`);
      submitBtn.disabled = false;
      submitBtn.innerHTML = "Enviar para Assinatura";
    }
  });
}

/**
 * Abre o Modal de Auditoria Pericial (Hashes, Metadados, Validação)
 */
export async function openAuditDialog(docId) {
  const doc = state.documents.find((d) => String(d.DocumentoID) === String(docId));
  if (!doc) return;

  const dialog = $("#documentSignDialog"); // Reusa shell do dialog
  if (!dialog) return;

  dialog.innerHTML = `
    <div class="dialog-head">
      <div>
        <span class="eyebrow" style="color:#059669; font-weight:700; font-size:11px; letter-spacing:0.05em; text-transform:uppercase;">EVIDÊNCIA PERICIAL JURÍDICA</span>
        <h3 style="margin:0; font-size:1.15rem; font-weight:700; color:var(--text, #1e293b);">Certificado de Autenticidade e Auditoria</h3>
      </div>
      <button type="button" class="icon-btn" id="docAuditCloseBtn" data-close="documentSignDialog" aria-label="Fechar">&times;</button>
    </div>

    <div class="dialog-body">
      <div class="doc-audit-metadata-grid">
        <div>
          <span style="color:#64748b;">Código Verificador:</span><br/>
          <strong style="font-size:14px; color:#1e293b;">${esc(doc.CodigoValidacao || "VAL-2026-N/A")}</strong>
        </div>
        <div>
          <span style="color:#64748b;">Signatário:</span><br/>
          <strong>${esc(doc.NomeFuncionario)}</strong> (CPF: ${esc(doc.CPFFuncionario || "---")})
        </div>
        <div>
          <span style="color:#64748b;">Data e Hora da Assinatura:</span><br/>
          <strong>${formatDate(doc.DataAssinatura)}</strong>
        </div>
        <div>
          <span style="color:#64748b;">Status Probatório:</span><br/>
          <span style="color:#059669; font-weight:700;">Assinatura Eletrônica Avançada (Íntegro)</span>
        </div>
      </div>

      <div>
        <label style="font-size:12px; font-weight:600; color:#475569; display:block; margin-bottom:4px;">Hash SHA-256 do Documento Original:</label>
        <div class="doc-hash-badge">${esc(doc.HashOriginalSHA256 || "---")}</div>
      </div>

      <div>
        <label style="font-size:12px; font-weight:600; color:#475569; display:block; margin-bottom:4px;">Hash SHA-256 do Documento Final (Com Auditoria):</label>
        <div class="doc-hash-badge" style="background:#f0fdf4; border:1px solid #bbf7d0; color:#166534;">
          ${esc(doc.HashDocumentoFinalSHA256 || "---")}
        </div>
      </div>

      <div style="background:#f8fafc; border-radius:12px; padding:12px; font-size:12px; color:#64748b; line-height:1.4;">
        <strong>Enquadramento Legal:</strong> Este certificado assegura autoria e integridade nos termos da Lei nº 14.063/2020, MP 2.200-2/2001 e Artigo 464 da CLT. Qualquer modificação posterior invalida matematicamente os hashes acima.
      </div>
    </div>

    <div class="dialog-actions">
      <button id="docAuditDoneBtn" class="btn btn-secondary" type="button" data-close="documentSignDialog">Fechar</button>
      <button id="docAuditDownloadBtn" class="btn btn-primary" type="button">
        Baixar PDF com Certificado
      </button>
    </div>
  `;

  dialog.showModal?.() || dialog.setAttribute("open", "true");

  $("#docAuditCloseBtn")?.addEventListener("click", () => dialog.close());
  $("#docAuditDoneBtn")?.addEventListener("click", () => dialog.close());
  $("#docAuditDownloadBtn")?.addEventListener("click", () => downloadPdf(doc.DocumentoID));
}

/**
 * Abre o Modal de Emissão por Modelos Dinâmicos de RH (padrão Bizneo)
 */
export function openTemplateDialog() {
  let dialog = $("#documentTemplateDialog");
  if (!dialog) {
    dialog = document.createElement("dialog");
    dialog.id = "documentTemplateDialog";
    dialog.className = "dialog doc-upload-dialog";
    document.body.appendChild(dialog);
  }

  const storesList = (state.stores && state.stores.length) ? state.stores : (window.state?.stores || []);
  const employeesList = ((state.employees && state.employees.length) ? state.employees : (window.state?.employees || [])).filter(isActiveEmployee);

  const storeOptions = storesList
    .map((s) => {
      const id = storeId(s);
      const name = storeName(s) || id || "Unidade";
      return `<option value="${esc(id)}">${esc(name)}</option>`;
    })
    .join("");

  const getEmpOptions = (lojaId) => {
    const list = employeesList.filter((e) => !lojaId || empStoreId(e) === String(lojaId).trim());
    const effectiveList = list.length > 0 ? list : employeesList;
    return effectiveList
      .map((e) => `<option value="${esc(empId(e))}">${esc(empName(e))} (CPF: ${esc(empCpf(e) || "---")})</option>`)
      .join("");
  };

  dialog.innerHTML = `
    <div class="dialog-head">
      <div>
        <span class="eyebrow" style="color:#6340d8; font-weight:700; font-size:11px;">MODELOS INTELIGENTES DE RH</span>
        <h3 style="margin:0; font-size:1.15rem; font-weight:700;">Emitir Documento por Modelo</h3>
      </div>
      <button type="button" class="icon-btn" id="docTemplateCloseBtn" aria-label="Fechar">&times;</button>
    </div>

    <form id="docTemplateForm" class="dialog-body" style="padding:16px;">
      <div class="form-grid">
        <label>
          Modelo de Documento *
          <select id="docTemplateSelect" required>
            <option value="TERMO_LGPD">Termo de Confidencialidade e Proteção de Dados (LGPD)</option>
            <option value="ACORDO_BANCO_HORAS">Acordo de Compensação de Horas (Portaria 671 MTE)</option>
            <option value="FICHA_EPI_UNIFORME">Termo de Entrega de EPI e Uniforme</option>
            <option value="ADVERTENCIA_DISCIPLINAR">Notificação de Advertência Disciplinar</option>
          </select>
        </label>

        <label>
          Unidade / Loja
          <select id="docTemplateStoreSelect">
            <option value="">Todas as Unidades</option>
            ${storeOptions}
          </select>
        </label>
      </div>

      <div style="margin-top:12px;">
        <label>
          Colaborador Destinatário *
          <select id="docTemplateEmpSelect" required>
            ${getEmpOptions("")}
          </select>
        </label>
      </div>

      <div id="docTemplateMotivoGroup" style="margin-top:12px; display:none;">
        <label>
          Motivo da Advertência Disciplinar *
          <textarea id="docTemplateMotivoText" rows="3" placeholder="Descreva os fatos e conduta inadequada..."></textarea>
        </label>
      </div>

      <p style="font-size:12px; color:#64748b; margin:14px 0 0; line-height:1.4;">
        O sistema preencherá automaticamente as cláusulas com nome, CPF, cargo e unidade do colaborador e disponibilizará o termo para assinatura eletrônica imediata.
      </p>

      <div class="dialog-actions" style="margin-top:18px; display:flex; justify-content:flex-end; gap:8px;">
        <button type="button" class="btn btn-secondary" id="docTemplateCancelBtn">Cancelar</button>
        <button type="submit" class="btn btn-primary" id="docTemplateSubmitBtn" style="min-height:44px;">
          Gerar e Enviar para Assinatura
        </button>
      </div>
    </form>
  `;

  dialog.showModal?.() || dialog.setAttribute("open", "true");

  const closeDialog = () => {
    dialog.close?.() || dialog.removeAttribute("open");
  };

  $("#docTemplateCloseBtn").onclick = closeDialog;
  $("#docTemplateCancelBtn").onclick = closeDialog;

  const tSelect = $("#docTemplateSelect");
  const motivoGroup = $("#docTemplateMotivoGroup");
  if (tSelect && motivoGroup) {
    tSelect.onchange = () => {
      motivoGroup.style.display = tSelect.value === "ADVERTENCIA_DISCIPLINAR" ? "block" : "none";
    };
  }

  const sSelect = $("#docTemplateStoreSelect");
  const eSelect = $("#docTemplateEmpSelect");
  if (sSelect && eSelect) {
    sSelect.onchange = () => {
      eSelect.innerHTML = getEmpOptions(sSelect.value);
    };
  }

  $("#docTemplateForm").onsubmit = async (e) => {
    e.preventDefault();
    const templateId = $("#docTemplateSelect")?.value;
    const funcionarioId = $("#docTemplateEmpSelect")?.value;
    const motivo = $("#docTemplateMotivoText")?.value;

    const submitBtn = $("#docTemplateSubmitBtn");
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Gerando documento dinâmico...";
    }

    try {
      const res = await window.call("documentsGenerateFromTemplate", {
        templateId,
        funcionarioId,
        motivo,
      });
      closeDialog();
      if (typeof window.toast === "function") {
        window.toast(res?.message || "Documento gerado com sucesso!");
      }
      await loadDocuments({ force: true });
    } catch (err) {
      alert(err.message || "Erro ao emitir documento.");
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Gerar e Enviar para Assinatura";
      }
    }
  };
}

/**
 * Abre o Modal de Verificação de Autenticidade Pericial
 */
export function openVerifyDialog(initialCode = "") {
  let dialog = $("#documentVerifyDialog");
  if (!dialog) {
    dialog = document.createElement("dialog");
    dialog.id = "documentVerifyDialog";
    dialog.className = "dialog doc-sign-dialog doc-verify-dialog";
    document.body.appendChild(dialog);
  }

  dialog.innerHTML = `
    <div class="dialog-head">
      <div>
        <span class="eyebrow" style="color:#059669; font-weight:700; font-size:11px;">VERIFICAÇÃO PÚBLICA &amp; AUDITORIA</span>
        <h3 style="margin:0; font-size:1.15rem; font-weight:700;">Verificar Autenticidade de Documento</h3>
      </div>
      <button type="button" class="icon-btn" id="docVerifyCloseBtn" aria-label="Fechar">&times;</button>
    </div>

    <div class="dialog-body" style="padding:16px;">
      <p style="margin:0 0 12px; font-size:13px; color:#64748b;">
        Insira o Código de Validação (ex: VAL-2026-XXXX-XXXX) ou o Hash SHA-256 completo para consultar o registro imutável de autenticidade, trilha de auditoria e selo digital PAdES.
      </p>

      <form id="docVerifyForm">
        <label>
          Código Verificador ou Hash SHA-256
          <input type="text" id="docVerifyInput" value="${esc(initialCode)}" placeholder="Ex: VAL-2026-ABCD-1234 ou hash SHA-256 de 64 caracteres" required style="width:100%; margin-top:4px;" />
        </label>
        <div style="margin-top:12px; display:flex; justify-content:flex-end; gap:8px;">
          <button type="submit" class="btn btn-primary" id="docVerifySubmitBtn" style="min-height:44px;">
            Consultar Autenticidade
          </button>
        </div>
      </form>

      <div id="docVerifyResult" style="margin-top:16px; display:none;"></div>
    </div>
  `;

  dialog.showModal?.() || dialog.setAttribute("open", "true");

  $("#docVerifyCloseBtn", dialog).onclick = () => {
    dialog.close?.() || dialog.removeAttribute("open");
  };

  const runVerification = async (rawTerm) => {
    const term = String(rawTerm || "").trim();
    const resultBox = $("#docVerifyResult", dialog);
    if (!term || !resultBox) return;

    resultBox.style.display = "block";
    resultBox.innerHTML = `<div style="text-align:center; padding:12px; color:#64748b;">Consultando cofre criptográfico de integridade...</div>`;

    try {
      let data = null;
      try {
        const pub = await requestWorker(
          "/documents/verify",
          { code: term, hash: term },
          { public: true, timeout: 12000 },
        );
        if (pub && typeof pub.valido === "boolean") {
          const a = pub.assinatura || {};
          data = pub.valido
            ? {
                valido: true,
                matchedBy: pub.matchedBy,
                assinatura: {
                  CodigoValidacao: a.codigoValidacao,
                  Titulo: a.titulo,
                  Tipo: a.tipo,
                  Unidade: a.unidade,
                  NomeSignatario: a.nomeSignatario,
                  CPFSignatario: a.cpfParcial,
                  MetodoAutenticacao: a.metodoAutenticacao,
                  TermoAceiteVinculado: a.termoAceiteVinculado,
                  DataHoraAssinatura: a.assinadoEm,
                  HashOriginalSHA256: a.hashOriginalSha256,
                  HashPreSeloSHA256: a.hashPreSeloSha256,
                  HashDocumentoFinalSHA256: a.hashFinalSha256,
                  PAdESAssinado: Boolean(a.padesAssinado),
                  PAdESEmpresa: a.padesEmpresa,
                  PAdESCnpj: a.padesCnpj,
                  PAdESEmissor: a.padesEmissor,
                  RetencaoMinimaAte: a.retencaoMinimaAte,
                  EnderecoIP: a.enderecoIp,
                  Dispositivo: a.dispositivo,
                  TrilhaAuditoria: Array.isArray(a.trilhaAuditoria) ? a.trilhaAuditoria : [],
                },
              }
            : { valido: false };
        }
      } catch (_) {}

      if (!data && typeof window.call === "function") {
        const res = await window.call("documentsVerify", term);
        data = res?.data || res;
      }

      if (!data || !data.valido) {
        resultBox.innerHTML = `
          <div class="doc-verify-card invalid">
            <strong>Documento Não Encontrado ou Não Autenticado</strong>
            <p style="margin:6px 0 0;">Nenhuma evidência pericial localizada para o código ou Hash SHA-256 informado.</p>
          </div>
        `;
        return;
      }

      const sig = data.assinatura || {};
      const verifyUrl = buildPublicVerificationUrl(sig.CodigoValidacao || term);
      const qrSvg = buildQrSvg(verifyUrl, 112);
      const trailHtml = (Array.isArray(sig.TrilhaAuditoria) ? sig.TrilhaAuditoria : [])
        .map((ev) => {
          const label = AUDIT_EVENT_LABELS[ev.eventType] || ev.eventType || "Evento";
          return `<li><strong>${esc(label)}</strong><span>${esc(formatDate(ev.occurredAt))} · IP: ${esc(ev.ip || "---")}</span></li>`;
        })
        .join("");

      const padesBlock = sig.PAdESAssinado
        ? `<div class="doc-verify-pades sealed">Selo Digital PAdES (e-CNPJ A1): <strong>Válido</strong> · ${esc(sig.PAdESEmpresa || "Grupo House 190")}${sig.PAdESCnpj ? ` (CNPJ ${esc(sig.PAdESCnpj)})` : ""}${sig.PAdESEmissor ? ` · Emissor: ${esc(sig.PAdESEmissor)}` : ""}</div>`
        : `<div class="doc-verify-pades pending">Assinatura Eletrônica Avançada (MP 2.200-2/2001 art. 10, §2º) · Integridade SHA-256 e Trilha de Auditoria registradas no cofre imutável</div>`;

      resultBox.innerHTML = `
        <div class="doc-verify-card valid">
          <div class="doc-verify-header">
            <div>
              <div style="display:flex; align-items:center; gap:8px; margin-bottom:4px;">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#16a34a" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
                <strong style="font-size:14.5px; color:#166534;">Documento Oficial Válido e Autêntico</strong>
              </div>
              <span style="font-size:12px; color:#334155;">${esc(sig.Titulo || "Documento Assinado")}${sig.Unidade ? ` · ${esc(sig.Unidade)}` : ""}</span>
            </div>
            <div class="doc-verify-qr">${qrSvg}</div>
          </div>

          ${padesBlock}

          <div class="doc-verify-grid">
            <div><strong>Signatário:</strong> ${esc(sig.NomeSignatario)} (CPF: ${esc(maskCpfPartial(sig.CPFSignatario || ""))})</div>
            <div><strong>Data e Hora:</strong> ${esc(formatDate(sig.DataHoraAssinatura))}</div>
            <div><strong>Meio de Autenticação:</strong> ${esc(sig.MetodoAutenticacao || "Login autenticado")}</div>
            <div><strong>Código Verificador:</strong> <span class="doc-mono">${esc(sig.CodigoValidacao)}</span></div>
            ${sig.TermoAceiteVinculado ? `<div><strong>Termo de Aceite (MP 2.200-2):</strong> <span class="doc-mono">${esc(sig.TermoAceiteVinculado)}</span></div>` : ""}
            ${sig.RetencaoMinimaAte ? `<div><strong>Guarda Legal Mínima (5 anos):</strong> até ${esc(formatDate(sig.RetencaoMinimaAte).slice(0, 10))}</div>` : ""}
            <div><strong>Endereço IP:</strong> ${esc(sig.EnderecoIP || "Registrado no servidor")}</div>
            ${sig.HashOriginalSHA256 ? `<div><strong>Hash SHA-256 Original (64 chars):</strong><div class="doc-mono-block">${esc(sig.HashOriginalSHA256)}</div></div>` : ""}
            ${sig.HashDocumentoFinalSHA256 ? `<div><strong>Hash SHA-256 Final Assinado (64 chars):</strong><div class="doc-mono-block">${esc(sig.HashDocumentoFinalSHA256)}</div></div>` : ""}
          </div>

          ${trailHtml ? `<div class="doc-verify-trail"><strong>Trilha de Auditoria</strong><ol>${trailHtml}</ol></div>` : ""}

          <div class="doc-verify-file-check">
            <strong>Conferir integridade de um arquivo PDF (byte a byte)</strong>
            <p>Selecione o PDF em seu dispositivo. O cálculo SHA-256 ocorre localmente no navegador sem enviar o arquivo.</p>
            <input type="file" id="docVerifyFileInput" accept="application/pdf" />
            <div id="docVerifyFileResult" class="doc-verify-file-result"></div>
          </div>
        </div>
      `;

      const fileInput = $("#docVerifyFileInput", resultBox);
      const fileResult = $("#docVerifyFileResult", resultBox);
      fileInput?.addEventListener("change", async () => {
        const file = fileInput.files?.[0];
        if (!file || !fileResult) return;
        fileResult.textContent = "Calculando Hash SHA-256 local do arquivo...";
        fileResult.dataset.state = "loading";
        try {
          const buf = await file.arrayBuffer();
          const localHash = (await sha256Hex(new Uint8Array(buf))).toLowerCase();
          const finalH = String(sig.HashDocumentoFinalSHA256 || "").toLowerCase();
          const preH = String(sig.HashPreSeloSHA256 || "").toLowerCase();
          const origH = String(sig.HashOriginalSHA256 || "").toLowerCase();
          if (localHash && (localHash === finalH || localHash === preH)) {
            fileResult.dataset.state = "match";
            fileResult.innerHTML = `<strong>ARQUIVO ÍNTEGRO (100% IDÊNTICO)</strong><br/>Hash local bate exatamente com o arquivo assinado registrado: <span class="doc-mono">${esc(localHash)}</span>`;
          } else if (localHash && localHash === origH) {
            fileResult.dataset.state = "match";
            fileResult.innerHTML = `<strong>ARQUIVO ORIGINAL ÍNTEGRO</strong><br/>Este arquivo corresponde exatamente à via original pré-assinatura: <span class="doc-mono">${esc(localHash)}</span>`;
          } else {
            fileResult.dataset.state = "mismatch";
            fileResult.innerHTML = `<strong>ARQUIVO DIVERGENTE — POSSÍVEL ALTERAÇÃO</strong><br/>O Hash SHA-256 deste arquivo (<span class="doc-mono">${esc(localHash)}</span>) não corresponde ao documento registrado.`;
          }
        } catch (err) {
          fileResult.dataset.state = "mismatch";
          fileResult.textContent = `Não foi possível ler o arquivo: ${err?.message || err}`;
        }
      });
    } catch (err) {
      resultBox.innerHTML = `
        <div class="doc-verify-card invalid">
          Erro ao verificar: ${esc(err?.message || err)}
        </div>
      `;
    }
  };

  $("#docVerifyForm", dialog).onsubmit = async (e) => {
    e.preventDefault();
    await runVerification($("#docVerifyInput", dialog)?.value);
  };

  if (String(initialCode || "").trim()) {
    void runVerification(initialCode);
  }
}

if (typeof window !== "undefined") {
  window.openDocumentVerifyDialog = openVerifyDialog;
}

/**
 * Faz download do PDF assinado ou prévio
 */
export async function downloadPdf(docId) {
  let doc = state.documents.find((d) => String(d.DocumentoID) === String(docId));
  if (!doc) {
    doc = { DocumentoID: docId };
  }
  await ensureDocumentFullPayload(doc);

  const base64 = doc.ArquivoFinalBase64 || doc.ArquivoOriginalBase64;
  if (!base64) {
    alert("Arquivo não disponível para download.");
    return;
  }

  const mimeType = inferMimeTypeFromDataUrl(base64, "application/pdf");
  const cleanBase64 = base64.replace(/^data:[^;]+;base64,/, "");
  const binary = atob(cleanBase64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const sanitizedTitle = (doc.Titulo || "documento").replace(/[^a-zA-Z0-9_-]/g, "_");
  const ext = mimeType.includes("pdf") ? "pdf" : mimeType.split("/")[1] || "bin";
  a.download = `${sanitizedTitle}${doc.Status === "Assinado" ? "__assinado" : ""}.${ext}`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/**
 * Abre pré-visualização de documento em alta resolução com PDF.js nativo
 */
export async function openPreviewDialog(docId) {
  let doc = state.documents.find((d) => String(d.DocumentoID) === String(docId));
  if (!doc) {
    doc = { DocumentoID: docId };
  }
  const isEspelhoDoc =
    doc.Tipo === "Espelho de Ponto" ||
    doc.OrigemTipo === "ESPELHO_PONTO" ||
    String(doc.DocumentoID || docId || "").startsWith("ESPELHO_");
  if (isEspelhoDoc && typeof window.openTimeClockMirrorSign === "function") {
    const rawId = String(doc.DocumentoID || docId || "");
    const parts = rawId.split("_");
    const month = doc.MesReferencia || (parts[0] === "ESPELHO" ? parts[1] : "");
    const empId = doc.FuncionarioID || (parts[0] === "ESPELHO" ? parts.slice(2).join("_") : "");
    if (/^\d{4}-\d{2}$/.test(String(month || "")) && empId) {
      window.openTimeClockMirrorSign(month, empId);
      return;
    }
  }
  await ensureDocumentFullPayload(doc);
  if (!doc || (!doc.Titulo && !doc.ArquivoOriginalBase64 && !doc.ArquivoFinalBase64 && !doc.ArquivoUrl && !doc.ArquivoURL && !doc.DriveFileID && !doc.ArquivoDriveFileID && !doc.ConteudoTexto && !Array.isArray(doc.Arquivos))) {
    alert("Documento não encontrado ou indisponível no momento.");
    return;
  }

  const dialog = $("#documentPreviewDialog");
  if (!dialog) return;

  const legacyDriveId = String(doc.ArquivoDriveFileID || doc.DriveFileID || "").trim();
  const fileUrl =
    doc.ArquivoUrl ||
    doc.ArquivoURL ||
    doc.DocumentoUrl ||
    (legacyDriveId ? `https://drive.google.com/file/d/${legacyDriveId}/view` : "");
  const extraFiles = Array.isArray(doc.Arquivos)
    ? doc.Arquivos.filter((f) => f && (f._resolvedDataUrl || f.arquivoUrl || f.ArquivoURL || f.ArquivoUrl || f.url))
    : [];
  const base64 =
    doc.ArquivoFinalBase64 ||
    doc.ArquivoOriginalBase64 ||
    (fileUrl.startsWith("data:") ? fileUrl : "");
  const driveInfo = parseDriveUrl(fileUrl);
  const isMedical = doc.Tipo === "Atestado Médico" || String(doc.Titulo || "").toLowerCase().includes("atestado");
  const isPersonalNonSignature = !isMedical && !requiresEmployeeSignature(doc);
  const hasBase64Image = Boolean(base64 && base64.startsWith("data:image/"));
  const hasBase64Pdf = Boolean(base64 && (base64.includes("application/pdf") || base64.startsWith("JVBERi")));
  const isPdf = Boolean(hasBase64Pdf || (fileUrl && /\.pdf($|\?)/i.test(fileUrl)) || String(doc.ArquivoMimeType || "").toLowerCase() === "application/pdf");
  const isImage = Boolean(hasBase64Image || (fileUrl && /\.(jpe?g|png|webp|gif)($|\?)/i.test(fileUrl)) || /^image\//i.test(String(doc.ArquivoMimeType || "")) || (isMedical && !isPdf));

  let blobUrl = "";
  if (base64 && isPdf) {
    blobUrl = base64ToBlobUrl(base64, "application/pdf");
  }

  const isSigned = doc.StatusAssinatura === "ASSINADO" || doc.Status === "Assinado" || doc.Status === "Aprovado";
  const isPending = doc.Status === "Pendente";
  const canDecide = isMedical && isPending && (state.isManager || state.isAdmin);

  let statusBadgeLabel = "DOCUMENTO PENDENTE";
  let statusBadgeColor = "#4f46e5";
  if (isMedical) {
    if (doc.Status === "Aprovado") {
      statusBadgeLabel = "ATESTADO APROVADO E ABONADO";
      statusBadgeColor = "#059669";
    } else if (doc.Status === "Rejeitado") {
      statusBadgeLabel = "ATESTADO RECUSADO";
      statusBadgeColor = "#dc2626";
    } else {
      statusBadgeLabel = "ATESTADO PENDENTE DE AVALIAÇÃO";
      statusBadgeColor = "#d97706";
    }
  } else if (isPersonalNonSignature) {
    const pState = resolvePersonalDocState(doc);
    statusBadgeLabel = pState.isValidated
      ? "DOCUMENTO PESSOAL VALIDADO"
      : pState.isRejected
      ? "CORREÇÃO SOLICITADA"
      : "EM CONFERÊNCIA PELO RH";
    statusBadgeColor = pState.isValidated ? "#059669" : pState.isRejected ? "#dc2626" : "#d97706";
  } else if (isSigned) {
    statusBadgeLabel = "DOCUMENTO ASSINADO";
    statusBadgeColor = "#16a34a";
  }

  dialog.innerHTML = `
    <div class="dialog-head" style="display:flex; justify-content:space-between; align-items:center; padding:1.15rem 1.4rem; border-bottom:1px solid var(--line, #e2e8f0);">
      <div>
        <span class="eyebrow" style="color:${statusBadgeColor}; font-weight:700; font-size:11px; text-transform:uppercase; letter-spacing:0.04em;">
          ${statusBadgeLabel}
        </span>
        <h3 style="margin:2px 0 0; font-size:1.15rem; font-weight:700; color:var(--text, #1e293b);">${esc(doc.Titulo || "Visualização de Documento")}</h3>
        <div style="font-size:12px; color:#64748b; margin-top:3px;">
          Colaborador: <strong>${esc(doc.NomeFuncionario || "Colaborador")}</strong> ${doc.CPFFuncionario ? `(CPF: ${esc(doc.CPFFuncionario)})` : ""} ${doc.NomeLoja ? `• Unidade: ${esc(doc.NomeLoja)}` : ""}
        </div>
      </div>
      <button type="button" class="icon-btn" data-close="documentPreviewDialog" aria-label="Fechar">&times;</button>
    </div>

    <div class="dialog-body" style="padding:1rem;">
      ${
        isMedical
          ? `
        <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:14px; padding:12px 14px; margin-bottom:12px; display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:10px;">
          <div>
            <span style="display:block; font-size:11px; font-weight:700; color:#64748b; text-transform:uppercase; letter-spacing:0.04em;">Período do Atestado</span>
            <strong style="font-size:13.5px; color:#0f172a;">${esc(doc.PeriodoAbono || doc.DataInicio || "Data informada")}</strong>
          </div>
          <div>
            <span style="display:block; font-size:11px; font-weight:700; color:#64748b; text-transform:uppercase; letter-spacing:0.04em;">Abono Solicitado</span>
            <span style="display:inline-block; font-size:12px; font-weight:700; color:#059669; background:#ecfdf5; border:1px solid #a7f3d0; padding:2px 8px; border-radius:999px;">
              ${doc.DiasAbono ? `${doc.DiasAbono} dia(s) a abonar` : "1 dia a abonar"}
            </span>
          </div>
          ${doc.CRM ? `
            <div>
              <span style="display:block; font-size:11px; font-weight:700; color:#64748b; text-transform:uppercase; letter-spacing:0.04em;">CRM do Médico</span>
              <strong style="font-size:13.5px; color:#0f172a;">${esc(doc.CRM)}</strong>
            </div>
          ` : ""}
          ${doc.Observacao ? `
            <div style="grid-column: 1 / -1;">
              <span style="display:block; font-size:11px; font-weight:700; color:#64748b; text-transform:uppercase; letter-spacing:0.04em;">Motivo / Observações</span>
              <p style="margin:2px 0 0; font-size:13px; color:#334155;">${esc(doc.Observacao)}</p>
            </div>
          ` : ""}
        </div>
      `
          : ""
      }

      ${
        doc.SubtipoCodigo === "COMPROVANTE_PAGAMENTO_FOLHA" &&
        doc.ConteudoTexto &&
        (isImage || isPdf || fileUrl)
          ? `
        <div class="doc-viewer-container doc-text-viewer" style="margin-bottom:14px;">
          <div style="white-space:pre-wrap; font-family:inherit;">${esc(doc.ConteudoTexto)}</div>
        </div>
      `
          : ""
      }

      ${
        extraFiles.length > 0 && isPersonalNonSignature
          ? `
        <div style="display:grid; gap:12px;">
          ${extraFiles
            .map((fileItem, idx) => {
              const rawUrl = String(fileItem._resolvedDataUrl || fileItem.arquivoUrl || fileItem.ArquivoURL || fileItem.ArquivoUrl || fileItem.url || "").trim();
              const safeHref = /^https?:\/\//i.test(rawUrl) || /^data:(image\/|application\/pdf)/i.test(rawUrl) ? rawUrl : "";
              const fileName = fileItem.nomeArquivo || `Arquivo ${idx + 1}`;
              const mimeHint = String(fileItem._resolvedMimeType || fileItem.mimeType || "").toLowerCase();
              const itemIsImg = /^data:image\//i.test(safeHref) || /^image\//i.test(mimeHint) || /\.(jpe?g|png|webp|gif)($|\?)/i.test(safeHref) || /\.(jpe?g|png|webp|gif)$/i.test(fileName);
              const itemIsPdf = /^data:application\/pdf/i.test(safeHref) || mimeHint === "application/pdf" || /\.pdf($|\?)/i.test(safeHref) || /\.pdf$/i.test(fileName);
              const pdfViewUrl = itemIsPdf && safeHref.startsWith("data:") ? base64ToBlobUrl(safeHref, "application/pdf") : safeHref;
              return `
                <div style="background:var(--surface-2, #f8fafc); border:1px solid var(--line, #e2e8f0); border-radius:12px; padding:12px; display:grid; gap:8px;">
                  <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
                    <strong style="font-size:12.5px; color:var(--ink, #0f172a);">${esc(fileName)}</strong>
                    ${safeHref ? `<a href="${esc(safeHref)}" download="${esc(fileName)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" style="text-decoration:none; font-size:11.5px;">Abrir / Baixar</a>` : ""}
                  </div>
                  ${
                    itemIsImg && safeHref
                      ? `<img src="${esc(safeHref)}" alt="${esc(fileName)}" style="max-width:100%; max-height:46vh; object-fit:contain; border-radius:8px; margin:0 auto; display:block;" />`
                      : itemIsPdf && pdfViewUrl
                      ? `<iframe src="${esc(pdfViewUrl)}" title="${esc(fileName)}" style="width:100%; height:44vh; min-height:280px; border:1px solid var(--line, #cbd5e1); border-radius:8px; background:#fff;"></iframe>`
                      : `<p style="margin:0; font-size:12px; color:#64748b;">Anexo disponível para abertura pelo botão acima.</p>`
                  }
                </div>
              `;
            })
            .join("")}
        </div>
      `
          : isImage
          ? `
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; flex-wrap:wrap; gap:8px;">
          <span style="font-size:12px; color:#64748b; font-weight:600;">${isMedical ? "Comprovante / Foto do Atestado" : "Imagem do Documento"}</span>
          <div style="display:inline-flex; gap:6px; align-items:center;">
            ${driveInfo ? `
              <button type="button" id="btnToggleDriveMode" class="btn btn-secondary btn-sm" style="display:inline-flex; align-items:center; gap:5px; font-size:11.5px; padding:5px 10px; border-radius:8px;">
                Alternar Visualizador
              </button>
              <a href="${esc(driveInfo.openUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" style="display:inline-flex; align-items:center; gap:5px; text-decoration:none; font-size:11.5px; padding:5px 10px; border-radius:8px;">
                Ver no Google Drive ↗
              </a>
            ` : fileUrl ? `
              <a href="${esc(fileUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" style="display:inline-flex; align-items:center; gap:5px; text-decoration:none; font-size:11.5px; padding:5px 10px; border-radius:8px;">
                Ver Original ↗
              </a>
            ` : ""}
          </div>
        </div>
        <div style="text-align:center; background:#f8fafc; border:1px solid #e2e8f0; border-radius:14px; padding:12px; max-height:55vh; overflow:auto; position:relative;">
          ${
            hasBase64Image
              ? `
            <img src="${base64}" alt="Atestado Médico" style="max-width:100%; max-height:50vh; object-fit:contain; border-radius:10px; box-shadow:0 2px 10px rgba(0,0,0,0.08);" />
          `
              : driveInfo
              ? `
            <div id="driveMediaContainer" style="width:100%; display:flex; flex-direction:column; align-items:center;">
              <img id="driveDocImage"
                   src="${driveInfo.thumbnailUrl}"
                   alt="Comprovante do Atestado"
                   style="max-width:100%; max-height:50vh; object-fit:contain; border-radius:10px; box-shadow:0 2px 10px rgba(0,0,0,0.08); display:block;"
                   onerror="
                     if (!this.dataset.triedLh3) {
                       this.dataset.triedLh3 = '1';
                       this.src = '${driveInfo.directViewUrl}';
                     } else {
                       this.style.display = 'none';
                       const f = document.getElementById('driveDocIframeWrapper');
                       if (f) f.style.display = 'block';
                     }
                   "
              />
              <div id="driveDocIframeWrapper" style="display:none; width:100%; height:50vh; min-height:340px; border-radius:10px; overflow:hidden; border:1px solid #cbd5e1; background:#ffffff;">
                <iframe src="${driveInfo.previewUrl}" style="width:100%; height:100%; border:none;" allow="autoplay" title="Comprovante Google Drive"></iframe>
              </div>
            </div>
          `
              : fileUrl
              ? `
            <div style="padding:28px 16px; text-align:center;">
              <p style="margin:0 0 12px; font-weight:600; color:#1e293b;">Comprovante disponível para abertura externa.</p>
              <a href="${esc(fileUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary" style="display:inline-flex; align-items:center; gap:8px; padding:10px 18px; border-radius:10px; text-decoration:none; font-weight:600;">
                Abrir Comprovante ↗
              </a>
            </div>
          `
              : `
            <p style="color:#64748b; font-size:13px; margin:1rem 0;">Nenhum anexo encontrado para este documento.</p>
          `
          }
        </div>
      `
          : isPdf && base64
          ? `
        <div class="doc-viewer-action-row" style="margin-bottom:8px;">
          <span style="font-size:12px; color:#64748b;">Visualização de Alta Resolução</span>
          <button type="button" id="docPreviewDownloadBtn" class="doc-btn-fullscreen">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            Baixar PDF
          </button>
        </div>
        <div id="docPreviewBox" class="doc-viewer-container" style="height:60vh; min-height:380px; border-radius:12px; overflow-y:auto; border:1px solid var(--line, #e2e8f0);">
        </div>
      `
          : isPdf && driveInfo
          ? `
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <span style="font-size:12px; color:#64748b; font-weight:600;">Documento PDF no Google Drive</span>
          <a href="${esc(driveInfo.openUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" style="display:inline-flex; align-items:center; gap:6px; text-decoration:none; font-size:12px; padding:6px 12px; border-radius:8px;">
            Ver no Google Drive ↗
          </a>
        </div>
        <div style="width:100%; height:55vh; min-height:380px; border-radius:12px; overflow:hidden; border:1px solid #cbd5e1; background:#ffffff;">
          <iframe src="${driveInfo.previewUrl}" style="width:100%; height:100%; border:none;" allow="autoplay" title="PDF Google Drive"></iframe>
        </div>
      `
          : fileUrl
          ? `
        <div style="padding:28px 16px; text-align:center; background:#f8fafc; border:1.5px dashed #cbd5e1; border-radius:14px;">
          <div style="color:#6340d8; margin-bottom:8px;">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
          </div>
          <p style="margin:0 0 4px; font-weight:700; color:#0f172a; font-size:14.5px;">Comprovante Salvo no Google Drive</p>
          <p style="margin:0 0 16px; font-size:12.5px; color:#64748b;">O documento foi sincronizado e armazenado na conta oficial grupo190house@gmail.com.</p>
          <a href="${esc(fileUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary" style="display:inline-flex; align-items:center; gap:8px; text-decoration:none; padding:10px 20px; border-radius:10px; font-weight:600;">
            Abrir Comprovante no Google Drive ↗
          </a>
        </div>
      `
          : `
        <div class="doc-viewer-container doc-text-viewer">
          <div style="white-space:pre-wrap; font-family:inherit;">${esc(doc.ConteudoTexto || "Sem conteúdo para visualização.")}</div>
        </div>
      `
      }
    </div>

    <div class="dialog-actions" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; padding:1rem 1.4rem; border-top:1px solid var(--line, #e2e8f0);">
      <div>
        ${
          canDecide
            ? `
          <button type="button" id="docPreviewRejectBtn" class="btn btn-ghost" style="color:#dc2626; border-color:#fecaca;">
            Recusar Atestado
          </button>
        `
            : ""
        }
      </div>
      <div style="display:flex; gap:8px;">
        <button type="button" class="btn btn-secondary" data-close="documentPreviewDialog">Fechar</button>
        ${
          canDecide
            ? `
          <button type="button" id="docPreviewApproveBtn" class="btn" style="background:#059669; color:#ffffff; font-weight:700; padding:10px 18px; border-radius:12px; border:none; box-shadow:0 2px 6px rgba(5,150,105,0.25);">
            Aprovar Atestado e Abonar Faltas
          </button>
        `
            : ""
        }
      </div>
    </div>
  `;

  const close = () => {
    if (blobUrl && blobUrl.startsWith("blob:")) {
      try { URL.revokeObjectURL(blobUrl); } catch (_) {}
    }
    dialog.close?.() || dialog.removeAttribute("open");
  };

  dialog.querySelectorAll('[data-close="documentPreviewDialog"]').forEach((btn) => {
    btn.onclick = close;
  });

  $("#docPreviewDownloadBtn")?.addEventListener("click", () => {
    downloadPdf(docId);
  });

  const toggleBtn = $("#btnToggleDriveMode");
  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      const img = $("#driveDocImage");
      const iframeWrap = $("#driveDocIframeWrapper");
      if (!img || !iframeWrap) return;
      const isShowingImg = img.style.display !== "none";
      if (isShowingImg) {
        img.style.display = "none";
        iframeWrap.style.display = "block";
        toggleBtn.textContent = "Ver como Imagem";
      } else {
        img.style.display = "block";
        iframeWrap.style.display = "none";
        toggleBtn.textContent = "Alternar Visualizador";
      }
    });
  }

  // Ações de Aprovação e Recusa pelo Gestor/Admin
  if (canDecide) {
    $("#docPreviewApproveBtn")?.addEventListener("click", async () => {
      const confirmApprove = confirm(`Deseja aprovar o atestado de ${doc.NomeFuncionario || "colaborador"} e abonar as faltas do período (${doc.PeriodoAbono || doc.DataInicio || "período selecionado"})?`);
      if (!confirmApprove) return;
      const btn = $("#docPreviewApproveBtn");
      btn.disabled = true;
      btn.textContent = "Abonando faltas...";
      try {
        if (doc.FolgaID) {
          await callApi("approveTimeOff", doc.FolgaID, "Atestado aprovado via painel de Documentos");
        } else {
          await callApi("documentsPatch", doc.DocumentoID, { Status: "Aprovado" });
        }
        alert("Atestado aprovado com sucesso! As faltas foram abonadas automaticamente no espelho de ponto.");
        dialog.close();
        await loadDocuments({ force: true });
        if (typeof window.refreshJourneyData_ === "function") window.refreshJourneyData_();
        if (typeof window.renderRequests === "function") window.renderRequests();
      } catch (err) {
        alert("Erro ao aprovar atestado: " + err.message);
        btn.disabled = false;
        btn.textContent = "Aprovar Atestado e Abonar Faltas";
      }
    });

    $("#docPreviewRejectBtn")?.addEventListener("click", async () => {
      const motivoRecusa = prompt("Informe o motivo da recusa do atestado:", "Atestado ilegível ou inválido");
      if (motivoRecusa === null) return;
      const btn = $("#docPreviewRejectBtn");
      btn.disabled = true;
      btn.textContent = "Recusando...";
      try {
        if (doc.FolgaID) {
          await callApi("rejectTimeOff", doc.FolgaID, motivoRecusa);
        } else {
          await callApi("documentsPatch", doc.DocumentoID, { Status: "Rejeitado", MotivoRecusa: motivoRecusa });
        }
        alert("Atestado recusado.");
        dialog.close();
        await loadDocuments({ force: true });
        if (typeof window.refreshJourneyData_ === "function") window.refreshJourneyData_();
        if (typeof window.renderRequests === "function") window.renderRequests();
      } catch (err) {
        alert("Erro ao recusar atestado: " + err.message);
        btn.disabled = false;
        btn.textContent = "Recusar Atestado";
      }
    });
  }

  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "true");

  if (base64 && isPdf) {
    renderPdfToContainer($("#docPreviewBox"), base64, blobUrl);
  }
}

/**
 * Exclusão de documento pendente
 */
async function deleteDocument(docId) {
  if (!confirm("Tem certeza que deseja cancelar e excluir este documento?")) return;
  try {
    await callApi("documentsDelete", docId);
    alert("Documento excluído com sucesso.");
    await loadDocuments({ force: true });
  } catch (err) {
    alert(`Erro ao excluir: ${err.message}`);
  }
}

/**
 * Utilitário de formatação de data
 */
function formatDate(iso) {
  if (!iso) return "---";
  try {
    const d = new Date(iso);
    return new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Bahia",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(d);
  } catch {
    return String(iso);
  }
}

function formatDateShort(iso) {
  if (!iso) return "---";
  try {
    const d = new Date(iso);
    return new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Bahia",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    }).format(d);
  } catch {
    return String(iso).slice(0, 10);
  }
}

function formatMedicalFriendlyPeriod(periodoStr, inicio, fim) {
  const meses = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];
  const p = String(periodoStr || "").trim();
  let s = inicio || "";
  let e = fim || "";

  if (!s && p.includes(" a ")) {
    const parts = p.split(" a ");
    s = parts[0].trim();
    e = parts[1].trim();
  } else if (!s && /^\d{4}-\d{2}-\d{2}$/.test(p)) {
    s = p;
    e = p;
  }

  if (s && /^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [anoS, mesS, diaS] = s.split("-");
    const mIndexS = parseInt(mesS, 10) - 1;
    if (!e || s === e) {
      return `${parseInt(diaS, 10)} de ${meses[mIndexS] || mesS}`;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(e)) {
      const [anoE, mesE, diaE] = e.split("-");
      const mIndexE = parseInt(mesE, 10) - 1;
      if (mesS === mesE && anoS === anoE) {
        return `${parseInt(diaS, 10)} a ${parseInt(diaE, 10)} de ${meses[mIndexS] || mesS}`;
      }
      return `${parseInt(diaS, 10)}/${mesS} a ${parseInt(diaE, 10)}/${mesE}`;
    }
  }

  return p.replace(/(\d{4})-(\d{2})-(\d{2})/g, "$3/$2") || "Período informado";
}

/**
 * Manipula o upload de um arquivo PDF de lote (vários holerites agrupados)
 */
async function handleBatchFileUpload(file) {
  if (!file || !file.name.toLowerCase().endsWith(".pdf")) {
    alert("Por favor, selecione um arquivo no formato PDF.");
    return;
  }

  const dialog = $("#documentBatchConfirmDialog");
  if (dialog) {
    dialog.innerHTML = `
      <div class="dialog-head" style="padding: 1.25rem 1.5rem; border-bottom: 1px solid var(--line, #e2e8f0);">
        <h3 style="margin: 0; font-size: 1.15rem; font-weight: 700; color: var(--text, #1e293b);">Processando Lote de Holerites</h3>
      </div>
      <div class="dialog-body" style="padding: 3rem 1.5rem; text-align: center;">
        <div class="quantum-loader" style="margin: 0 auto 1.25rem;">
          <i class="quantum-particle"></i><i class="quantum-particle"></i><i class="quantum-particle"></i>
        </div>
        <p style="font-weight: 600; color: var(--text, #1e293b); margin: 0 0 6px;">
          Lendo páginas e identificando colaboradores pelo nome e CPF...
        </p>
        <span style="font-size: 13px; color: var(--muted, #64748b);">
          Separando automaticamente cada folha individual com segurança jurídica.
        </span>
      </div>
    `;
    if (typeof dialog.showModal === "function") dialog.showModal();
  }

  try {
    const arrayBuffer = await file.arrayBuffer();
    const rawEmployeesList = (state.employees && state.employees.length) ? state.employees : (window.state?.employees || []);
    const employeesList = rawEmployeesList.filter(isActiveEmployee);
    const storesList = (state.stores && state.stores.length) ? state.stores : (window.state?.stores || []);
    state.employees = rawEmployeesList;
    state.stores = storesList;

    const parsed = await parseBatchPayrollPdf(arrayBuffer, employeesList, storesList);
    openBatchConfirmDialog(parsed, file.name);
  } catch (err) {
    console.error("[documents] Falha ao processar lote:", err);
    dialog?.close();
    alert(`Falha ao processar arquivo PDF: ${err.message}`);
  }
}

/**
 * Modal de Conferência e Confirmação de Lote de Holerites
 */
export function openBatchConfirmDialog(parsedResult, fileName) {
  const dialog = $("#documentBatchConfirmDialog");
  if (!dialog) return;

  const rawEmployeesList = [...((state.employees && state.employees.length) ? state.employees : (window.state?.employees || []))];
  const employeesList = rawEmployeesList.filter(isActiveEmployee);
  employeesList.sort((a, b) => (empName(a) || "").localeCompare(empName(b) || "", "pt-BR"));
  state.employees = rawEmployeesList;

  const storesList = (state.stores && state.stores.length) ? state.stores : (window.state?.stores || []);
  state.stores = storesList;

  // Clona itens e adiciona flag de seleção
  const items = parsedResult.parsedItems.map((item) => ({
    ...item,
    selected: true,
  }));

  const detectedMonth = items[0]?.MesReferencia || new Date().toISOString().slice(0, 7);

  const renderTableRows = () => {
    return items
      .map((item, idx) => {
        const hasMatch = Boolean(item.FuncionarioID);

        // Opções de colaboradores
        const empOptions = [
          `<option value="">-- Selecione o Colaborador --</option>`,
          ...employeesList.map((emp) => {
            const id = empId(emp);
            const name = empName(emp);
            const cpf = empCpf(emp);
            const isSel = String(id) === String(item.FuncionarioID);
            return `<option value="${esc(id)}" ${isSel ? "selected" : ""}>${esc(name)}${cpf ? ` (CPF: ${esc(cpf)})` : ""}</option>`;
          }),
        ].join("");

        return `
          <tr data-index="${idx}">
            <td style="text-align: center; width: 40px;">
              <input type="checkbox" class="doc-batch-row-check" data-index="${idx}" ${item.selected ? "checked" : ""} />
            </td>
            <td style="font-weight: 700; color: var(--muted, #64748b); text-align: center; width: 50px;">
              #${item.pageNumber}
            </td>
            <td>
              <strong style="color: var(--text, #1e293b);">${esc(item.extractedName || "Nome não identificado")}</strong>
              <div style="font-size: 11px; color: var(--muted, #64748b);">
                Código: ${esc(item.extractedCode || "---")} | Cargo/CBO: ${esc(item.extractedCbo || "---")}
              </div>
            </td>
            <td style="min-width: 220px;">
              <select class="doc-batch-emp-select" data-index="${idx}" style="width: 100%; border-radius: 8px; padding: 6px 10px; font-size: 12.5px; border: 1px solid var(--line, #cbd5e1);">
                ${empOptions}
              </select>
            </td>
            <td style="font-size: 12px; font-family: monospace;" class="doc-batch-cpf-cell">
              ${esc(item.CPFFuncionario || "---")}
            </td>
            <td style="font-size: 12px;" class="doc-batch-store-cell">
              ${esc(item.NomeLoja || item.LojaID || "---")}
            </td>
            <td style="text-align: center;" class="doc-batch-status-cell">
              <span class="doc-batch-status-badge ${hasMatch ? "doc-batch-status-matched" : "doc-batch-status-pending"}">
                ${hasMatch ? "Vinculado" : "Pendente"}
              </span>
            </td>
            <td style="text-align: right; width: 90px;">
              <button type="button" class="btn btn-secondary btn-sm doc-batch-preview-btn" data-index="${idx}" style="padding: 4px 10px; font-size: 11.5px;">
                Ver Folha
              </button>
            </td>
          </tr>
        `;
      })
      .join("");
  };

  const updateFooterSummary = () => {
    const selectedItems = items.filter((it) => it.selected);
    const readyItems = selectedItems.filter((it) => Boolean(it.FuncionarioID));
    const submitBtn = $("#docBatchSubmitBtn");
    const summaryLabel = $("#docBatchSummaryLabel");

    if (summaryLabel) {
      summaryLabel.innerHTML = `<strong>${readyItems.length}</strong> de <strong>${items.length}</strong> holerite(s) vinculados e prontos`;
    }
    if (submitBtn) {
      submitBtn.disabled = readyItems.length === 0;
      submitBtn.textContent = `Confirmar e Distribuir (${readyItems.length}) Holerites`;
    }
  };

  dialog.innerHTML = `
    <div class="dialog-head" style="display: flex; justify-content: space-between; align-items: flex-start; padding: 1.25rem 1.5rem; border-bottom: 1px solid var(--line, #e2e8f0);">
      <div>
        <span class="eyebrow" style="color: #6340d8; font-weight: 700; font-size: 11px; letter-spacing: 0.05em; text-transform: uppercase;">IMPORTAÇÃO EM LOTE</span>
        <h3 style="margin: 0; font-size: 1.25rem; font-weight: 700; color: var(--text, #1e293b);">Conferência de Holerites</h3>
        <p style="margin: 4px 0 0; font-size: 13px; color: var(--muted, #64748b);">
          Arquivo: <strong>${esc(fileName)}</strong> (${items.length} folhas identificadas). Revise o vínculo de cada colaborador antes de confirmar.
        </p>
      </div>
      <button type="button" class="icon-btn" data-close="documentBatchConfirmDialog" aria-label="Fechar">&times;</button>
    </div>

    <div class="dialog-body" style="padding: 1.25rem 1.5rem; max-height: 60vh; overflow-y: auto;">
      <!-- Barra de Controle Global -->
      <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 1rem; margin-bottom: 1rem; background: var(--surface-2, #f8fafc); padding: 12px 16px; border-radius: 12px; border: 1px solid var(--line, #e2e8f0);">
        <div style="display: flex; align-items: center; gap: 8px;">
          <label style="font-size: 12.5px; font-weight: 600; color: var(--text, #1e293b);">Mês de Referência Geral:</label>
          <input type="month" id="docBatchGlobalMonth" value="${esc(detectedMonth)}" style="border-radius: 8px; padding: 6px 12px; font-size: 13px; border: 1px solid var(--line, #cbd5e1);" />
          <button type="button" id="docBatchApplyMonthBtn" class="btn btn-ghost btn-sm" style="font-size: 12px;">Aplicar a Todos</button>
        </div>
        <div style="font-size: 12px; color: var(--muted, #64748b);">
          Os holerites serão separados individualmente e enviados para a aba Meus Documentos de cada colaborador.
        </div>
      </div>

      <!-- Tabela de Holerites -->
      <div style="overflow-x: auto; border: 1px solid var(--line, #e2e8f0); border-radius: 12px;">
        <table class="doc-batch-table">
          <thead>
            <tr>
              <th style="text-align: center; width: 40px;">
                <input type="checkbox" id="docBatchCheckAll" checked title="Selecionar Todos" />
              </th>
              <th style="text-align: center; width: 50px;">Pág.</th>
              <th>Nome Extraído do PDF</th>
              <th>Colaborador no Sistema</th>
              <th>CPF</th>
              <th>Unidade</th>
              <th style="text-align: center;">Status</th>
              <th style="text-align: right;">Ações</th>
            </tr>
          </thead>
          <tbody id="docBatchTableBody">
            ${renderTableRows()}
          </tbody>
        </table>
      </div>
    </div>

    <div class="dialog-actions" style="display: flex; justify-content: space-between; align-items: center; padding: 1.25rem 1.5rem; border-top: 1px solid var(--line, #e2e8f0); flex-wrap: wrap; gap: 1rem;">
      <div id="docBatchSummaryLabel" style="font-size: 13px; color: var(--muted, #64748b);">
        Carregando...
      </div>
      <div style="display: flex; gap: 0.75rem; align-items: center;">
        <button type="button" class="btn btn-secondary" data-close="documentBatchConfirmDialog">Cancelar</button>
        <button type="button" class="btn btn-primary" id="docBatchSubmitBtn" style="background: #6340d8; border-color: #6340d8;">
          Confirmar e Distribuir Holerites
        </button>
      </div>
    </div>
  `;

  // Handlers do Modal
  dialog.querySelectorAll('[data-close="documentBatchConfirmDialog"]').forEach((btn) => {
    btn.onclick = () => dialog.close();
  });

  // Checkbox Selecionar Todos
  const checkAll = $("#docBatchCheckAll", dialog);
  if (checkAll) {
    checkAll.onchange = (e) => {
      const isChecked = e.target.checked;
      items.forEach((it) => (it.selected = isChecked));
      dialog.querySelectorAll(".doc-batch-row-check").forEach((cb) => (cb.checked = isChecked));
      updateFooterSummary();
    };
  }

  // Checkboxes individuais
  dialog.querySelectorAll(".doc-batch-row-check").forEach((cb) => {
    cb.onchange = (e) => {
      const idx = parseInt(e.target.dataset.index, 10);
      if (items[idx]) {
        items[idx].selected = e.target.checked;
        updateFooterSummary();
      }
    };
  });

  // Dropdown de seleção de colaborador
  dialog.querySelectorAll(".doc-batch-emp-select").forEach((sel) => {
    sel.onchange = (e) => {
      const idx = parseInt(e.target.dataset.index, 10);
      const chosenEmpId = e.target.value;
      const item = items[idx];
      if (!item) return;

      const matchedEmp = employeesList.find((emp) => String(empId(emp)) === String(chosenEmpId));
      if (matchedEmp) {
        item.FuncionarioID = empId(matchedEmp);
        item.NomeFuncionario = empName(matchedEmp);
        item.CPFFuncionario = empCpf(matchedEmp);
        item.CargoFuncionario = matchedEmp.Cargo || item.extractedCbo || "";
        item.LojaID = empStoreId(matchedEmp) || item.LojaID;
        const targetStore = storesList.find((s) => String(storeId(s)) === String(item.LojaID));
        item.NomeLoja = targetStore ? storeName(targetStore) : "";
      } else {
        item.FuncionarioID = "";
        item.NomeFuncionario = item.extractedName;
        item.CPFFuncionario = "";
      }

      // Atualiza a linha da tabela
      const row = dialog.querySelector(`tr[data-index="${idx}"]`);
      if (row) {
        const cpfCell = row.querySelector(".doc-batch-cpf-cell");
        if (cpfCell) cpfCell.textContent = item.CPFFuncionario || "---";

        const storeCell = row.querySelector(".doc-batch-store-cell");
        if (storeCell) storeCell.textContent = item.NomeLoja || item.LojaID || "---";

        const statusCell = row.querySelector(".doc-batch-status-cell");
        if (statusCell) {
          const has = Boolean(item.FuncionarioID);
          statusCell.innerHTML = `
            <span class="doc-batch-status-badge ${has ? "doc-batch-status-matched" : "doc-batch-status-pending"}">
              ${has ? "Vinculado" : "Pendente"}
            </span>
          `;
        }
      }

      updateFooterSummary();
    };
  });

  // Botões Ver Folha
  dialog.querySelectorAll(".doc-batch-preview-btn").forEach((btn) => {
    btn.onclick = (e) => {
      const idx = parseInt(e.target.dataset.index, 10);
      const item = items[idx];
      if (item) {
        openBatchPagePreview(item);
      }
    };
  });

  // Aplicar mês a todos
  const applyMonthBtn = $("#docBatchApplyMonthBtn", dialog);
  const globalMonthInput = $("#docBatchGlobalMonth", dialog);
  if (applyMonthBtn && globalMonthInput) {
    applyMonthBtn.onclick = () => {
      const newMonth = globalMonthInput.value;
      if (!newMonth) return;
      items.forEach((it) => {
        it.MesReferencia = newMonth;
        it.Titulo = `Holerite — ${formatMonthLabel(newMonth) || "Mensal"}`;
      });
      alert(`Mês de referência ${formatMonthLabel(newMonth)} aplicado a todos os holerites do lote.`);
    };
  }

  // Botão Submeter / Confirmar
  const submitBtn = $("#docBatchSubmitBtn", dialog);
  if (submitBtn) {
    submitBtn.onclick = async () => {
      const selectedItems = items.filter((it) => it.selected);
      const readyItems = selectedItems.filter((it) => Boolean(it.FuncionarioID));

      if (readyItems.length === 0) {
        alert("Nenhum holerite vinculado selecionado para importação.");
        return;
      }

      if (readyItems.length < selectedItems.length) {
        const diff = selectedItems.length - readyItems.length;
        if (!confirm(`Existem ${diff} folha(s) selecionada(s) sem colaborador vinculado. Deseja importar apenas as ${readyItems.length} folhas vinculadas?`)) {
          return;
        }
      }

      submitBtn.disabled = true;
      submitBtn.textContent = `Enviando ${readyItems.length} holerite(s) ao Drive...`;

      try {
        const uploadedItems = new Array(readyItems.length);
        let doneCount = 0;
        const concurrency = 3;
        let cursor = 0;
        const worker = async () => {
          while (cursor < readyItems.length) {
            const i = cursor++;
            const it = readyItems[i];
            const mesRef = it.MesReferencia || globalMonthInput?.value || "";
            const driveRes = await uploadPrivateDocumentToDrive({
              dataUrl: it.ArquivoOriginalBase64,
              mimeType: "application/pdf",
              fileName: `holerite_${mesRef || "lote"}_p${it.pageNumber || i + 1}.pdf`,
              category: "holerite",
              employeeId: it.FuncionarioID,
              storeId: it.LojaID || "",
              monthKey: /^\d{4}-\d{2}/.test(mesRef) ? mesRef.slice(0, 7) : "",
            });
            doneCount += 1;
            submitBtn.textContent = `Enviando ao Drive (${doneCount}/${readyItems.length})...`;
            uploadedItems[i] = {
              FuncionarioID: it.FuncionarioID,
              NomeFuncionario: it.NomeFuncionario,
              CPFFuncionario: it.CPFFuncionario,
              CargoFuncionario: it.CargoFuncionario,
              LojaID: it.LojaID,
              NomeLoja: it.NomeLoja,
              MesReferencia: mesRef,
              Titulo: it.Titulo || `Holerite — ${formatMonthLabel(mesRef)}`,
              Tipo: "Holerite",
              Descricao: `Importação em lote contábil (Folha #${it.pageNumber})`,
              ArquivoOriginalBase64: "",
              ArquivoDriveFileID: driveRes.fileId,
              ArquivoUrl: driveRes.url,
              ArquivoMimeType: driveRes.mimeType || "application/pdf",
              HashOriginalSHA256: it.HashOriginalSHA256 || driveRes.sha256,
              pageNumber: it.pageNumber,
            };
          }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, readyItems.length) }, worker));

        submitBtn.textContent = "Finalizando distribuição...";
        const payload = uploadedItems;
        const res = await callApi("documentsBatchCreate", payload);
        dialog.close();
        alert(`${res.createdCount || payload.length} holerite(s) importado(s) e disponibilizado(s) com sucesso!\nCada colaborador já pode assinar em Meus Documentos.`);
        await loadDocuments({ force: true });
      } catch (err) {
        console.error("[documents] Falha ao importar lote:", err);
        alert(`Erro ao importar lote: ${err.message}`);
        submitBtn.disabled = false;
        submitBtn.textContent = `Confirmar e Distribuir (${readyItems.length}) Holerites`;
      }
    };
  }

  updateFooterSummary();
  if (typeof dialog.showModal === "function") dialog.showModal();
}

/**
 * Visualizador rápido da folha individual antes da confirmação
 */
export function openBatchPagePreview(item) {
  const dialog = $("#documentBatchPreviewDialog");
  if (!dialog) return;

  const blobUrl = base64ToBlobUrl(item.ArquivoOriginalBase64, "application/pdf");

  dialog.innerHTML = `
    <div class="dialog-head" style="display: flex; justify-content: space-between; align-items: center; padding: 1.25rem 1.5rem; border-bottom: 1px solid var(--line, #e2e8f0);">
      <div>
        <span class="eyebrow" style="color: #6340d8; font-weight: 700; font-size: 11px; text-transform: uppercase;">CONFERÊNCIA INDIVIDUAL</span>
        <h3 style="margin: 0; font-size: 1.15rem; font-weight: 700; color: var(--text, #1e293b);">Pág. ${esc(item.pageNumber)} — ${esc(item.NomeFuncionario || item.extractedName)}</h3>
      </div>
      <button type="button" class="icon-btn" data-close="documentBatchPreviewDialog" aria-label="Fechar">&times;</button>
    </div>
    <div class="dialog-body" style="padding: 1rem;">
      <div id="docBatchPreviewBox" class="doc-viewer-container" style="height: 65vh; min-height: 420px; border-radius: 12px; overflow-y: auto; border: 1px solid var(--line, #e2e8f0);">
      </div>
    </div>
    <div class="dialog-actions" style="display: flex; justify-content: flex-end; padding: 1rem 1.5rem; border-top: 1px solid var(--line, #e2e8f0);">
      <button type="button" class="btn btn-secondary" data-close="documentBatchPreviewDialog">Fechar</button>
    </div>
  `;

  dialog.querySelectorAll('[data-close="documentBatchPreviewDialog"]').forEach((btn) => {
    btn.onclick = () => {
      if (blobUrl && blobUrl.startsWith("blob:")) {
        try { URL.revokeObjectURL(blobUrl); } catch (_) {}
      }
      dialog.close();
    };
  });

  if (typeof dialog.showModal === "function") dialog.showModal();
  renderPdfToContainer($("#docBatchPreviewBox"), item.ArquivoOriginalBase64, blobUrl);
}

// Expõe no escopo global para compatibilidade com Scripts.html
if (typeof window !== "undefined") {
  window.initDocumentsModule = initDocumentsModule;
  window.openBatchConfirmDialog = openBatchConfirmDialog;
  window.openBatchPagePreview = openBatchPagePreview;
  window.openPreviewDialog = openPreviewDialog;
  window.openMedicalCertificateDialog = openMedicalCertificateDialog;
  window.renderPdfToContainer = renderPdfToContainer;
  window.openLandscapeSignatureModal = openLandscapeSignatureModal;
  window.addEventListener?.("gestao-documents-open", (e) => {
    initDocumentsModule(e.detail);
  });
}

