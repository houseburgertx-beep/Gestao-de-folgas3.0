import { sendWhatsAppMessage, normalizeWhatsAppPhone } from "./whatsapp.js";
import {
  resolveStoreCertificate,
  signPdfPAdES,
  listConfiguredCertificatesStatus,
} from "./pades-signer.js";

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_COOLDOWN_MS = 45 * 1000;
const OTP_MAX_PER_HOUR = 6;
const OTP_MAX_ATTEMPTS = 5;
const RETENTION_YEARS = 5;
export const ACCEPTANCE_TERM_DOC_ID = "TERMO_ACEITE_ASSINATURA_ELETRONICA";
export const ACCEPTANCE_TERM_VERSION = "1.0";

const enc = new TextEncoder();

export function maskCpfPartial(cpf) {
  const raw = String(cpf || "").trim();
  if (/^\*{3}\.\d{3}\.\d{3}-\*{2}$/.test(raw)) return raw;
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 11) {
    return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
  }
  if (!raw || raw === "---" || /nao informado|não informado/i.test(raw)) {
    return "CPF não informado";
  }
  return raw.length > 4 ? `***${raw.slice(-4)}` : "***";
}

export function maskPhone(phone) {
  const norm = normalizeWhatsAppPhone(phone);
  const d = norm?.digits || String(phone || "").replace(/\D/g, "");
  if (d.length >= 12) {
    const ddd = d.startsWith("55") ? d.slice(2, 4) : d.slice(0, 2);
    return `(${ddd}) *****-${d.slice(-4)}`;
  }
  if (d.length >= 8) return `*****-${d.slice(-4)}`;
  return "";
}

export function maskEmail(email) {
  const raw = String(email || "").trim().toLowerCase();
  const [user, domain] = raw.split("@");
  if (!user || !domain) return "";
  const visible = user.length <= 2 ? user[0] : user.slice(0, 2);
  return `${visible}***@${domain}`;
}

export function extractRequestIp(request) {
  const cf = request?.headers?.get?.("CF-Connecting-IP");
  if (cf) return String(cf).trim();
  const xff = request?.headers?.get?.("X-Forwarded-For");
  if (xff) return String(xff).split(",")[0].trim();
  return "IP indisponível";
}

export function addYearsIso(isoString, years = RETENTION_YEARS) {
  const d = isoString ? new Date(isoString) : new Date();
  const out = new Date(d.getTime());
  out.setUTCFullYear(out.getUTCFullYear() + Number(years || RETENTION_YEARS));
  return out.toISOString();
}

function getSigningSecret(env) {
  const secret = String(
    env?.SIGNATURE_OTP_SECRET ||
    env?.INTEGRITY_PIN_SECRET ||
    env?.WA_SERVICE_TOKEN ||
    "",
  ).trim();
  if (!secret) throw new Error("Segredo criptográfico de assinatura não configurado no Worker.");
  return secret;
}

async function sha256HexBytes(bytes) {
  const buf = bytes instanceof Uint8Array
    ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    : bytes;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function generateSixDigitCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(arr[0] % 1000000).padStart(6, "0");
}

function generateRandomId(prefix) {
  const arr = new Uint8Array(12);
  crypto.getRandomValues(arr);
  const hex = Array.from(arr).map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${hex}`;
}

function base64ToUint8(b64) {
  const clean = String(b64 || "").replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  return new Uint8Array(Buffer.from(clean, "base64"));
}

function uint8ToBase64(u8) {
  return Buffer.from(u8).toString("base64");
}

async function sendOtpEmail(env, { to, name, code, docTitle }) {
  const apiKey = String(env?.RESEND_API_KEY || "").trim();
  const from = String(env?.EMAIL_FROM || "Grupo House 190 <assinaturas@grupohouse190.com.br>").trim();
  if (!apiKey) {
    return { success: false, skipped: true, error: "email_provider_not_configured" };
  }
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject: `Código de assinatura eletrônica: ${code} — Grupo House 190`,
        text: [
          `Olá, ${name || "Colaborador"}!`,
          "",
          `Seu código de confirmação para assinar eletronicamente "${docTitle || "Documento"}":`,
          "",
          `CODIGO: ${code}`,
          "",
          "Válido por 10 minutos. Não compartilhe este código com terceiros.",
          "Grupo House 190 — Gestão de Documentos",
        ].join("\n"),
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      return { success: false, error: `email_http_${res.status}: ${txt.slice(0, 120)}` };
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: String(err?.message || err) };
  }
}

async function recordSignatureEvent(env, {
  docId,
  employeeId,
  eventType,
  actorUid = "",
  ip = "",
  userAgent = "",
  metadata = {},
  occurredAt = new Date().toISOString(),
}) {
  const eventId = generateRandomId("evt");
  await env.DB.prepare(
    `INSERT INTO signature_events(event_id, doc_id, employee_id, event_type, actor_uid, ip, user_agent, metadata_json, occurred_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      eventId,
      String(docId || ""),
      String(employeeId || ""),
      String(eventType || ""),
      String(actorUid || ""),
      String(ip || ""),
      String(userAgent || "").slice(0, 300),
      JSON.stringify(metadata || {}),
      occurredAt,
    )
    .run();
  return {
    eventId,
    docId,
    employeeId,
    eventType,
    ip,
    userAgent: String(userAgent || "").slice(0, 160),
    metadata,
    occurredAt,
  };
}

async function listDocEvents(env, docId) {
  const rows = await env.DB.prepare(
    `SELECT event_id, event_type, ip, user_agent, metadata_json, occurred_at
     FROM signature_events
     WHERE doc_id = ?
     ORDER BY occurred_at ASC`,
  )
    .bind(String(docId || ""))
    .all();
  return (rows?.results || []).map((r) => ({
    eventId: r.event_id,
    eventType: r.event_type,
    ip: r.ip || "",
    userAgent: r.user_agent || "",
    metadata: safeParseJson(r.metadata_json, {}),
    occurredAt: r.occurred_at,
  }));
}

function safeParseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

async function resolveEmployeeRecord(env, database, token, profile) {
  const empId = String(profile?.FuncionarioID || "").trim();
  const employees = await database(env, token, "tables/Funcionarios").catch(() => ({}));
  const list = Object.values(employees || {}).filter(Boolean);
  if (empId) {
    const byId = list.find((e) => String(e.FuncionarioID || "") === empId);
    if (byId) return byId;
  }
  const email = String(profile?.Email || "").trim().toLowerCase();
  if (email) {
    const byEmail = list.find((e) => String(e.Email || "").trim().toLowerCase() === email);
    if (byEmail) return byEmail;
  }
  return null;
}

function buildAvailableChannels(env, employee, profile) {
  const rawPhone = String(employee?.WhatsApp || employee?.Telefone || employee?.Celular || profile?.Telefone || "").trim();
  const normPhone = normalizeWhatsAppPhone(rawPhone);
  const rawEmail = String(employee?.Email || profile?.Email || "").trim().toLowerCase();
  const emailConfigured = Boolean(String(env?.RESEND_API_KEY || "").trim());
  const waConfigured = String(env?.WA_ENABLED || "true").toLowerCase() !== "false";

  const channels = [];
  if (normPhone && waConfigured) {
    channels.push({
      channel: "whatsapp",
      label: "WhatsApp cadastrado no RH",
      destinationMasked: maskPhone(normPhone.digits),
      available: true,
    });
  }
  if (rawEmail && rawEmail.includes("@")) {
    channels.push({
      channel: "email",
      label: "E-mail cadastrado no RH",
      destinationMasked: maskEmail(rawEmail),
      available: emailConfigured,
      unavailableReason: emailConfigured ? "" : "Envio por e-mail ainda não ativado; utilize o WhatsApp cadastrado no RH.",
    });
  }
  return { channels, rawPhone: normPhone?.digits || "", rawEmail };
}

async function loadAcceptanceTerm(env, employeeId, employee) {
  if (employeeId) {
    const row = await env.DB.prepare(
      `SELECT term_id, term_version, validation_code, accepted_at, retention_until, otp_channel, otp_destination_masked, signed_pdf_sha256
       FROM signature_acceptance_terms
       WHERE employee_id = ?
       ORDER BY accepted_at DESC
       LIMIT 1`,
    )
      .bind(String(employeeId))
      .first();
    if (row) {
      return {
        accepted: true,
        termId: row.term_id,
        version: row.term_version,
        validationCode: row.validation_code,
        acceptedAt: row.accepted_at,
        retentionUntil: row.retention_until,
        otpChannel: row.otp_channel || "",
        otpDestinationMasked: row.otp_destination_masked || "",
        signedPdfSha256: row.signed_pdf_sha256 || "",
      };
    }
  }
  if (employee?.TermoAssinaturaEletronicaCiente && employee?.TermoAssinaturaEletronicaID) {
    return {
      accepted: true,
      termId: String(employee.TermoAssinaturaEletronicaID),
      version: String(employee.TermoAssinaturaEletronicaVersao || ACCEPTANCE_TERM_VERSION),
      validationCode: String(employee.TermoAssinaturaEletronicaCodigo || ""),
      acceptedAt: String(employee.TermoAssinaturaEletronicaData || ""),
      retentionUntil: addYearsIso(employee.TermoAssinaturaEletronicaData || new Date().toISOString()),
    };
  }
  return { accepted: false, termId: "", version: ACCEPTANCE_TERM_VERSION };
}

/**
 * POST /documents/open
 * Registra abertura/visualização do documento com IP e timestamp autoritativos do servidor.
 */
export async function handleDocumentOpen({ request, env, uid, profile, body, database, token }) {
  const docId = String(body?.docId || body?.DocumentoID || "").trim();
  if (!docId || docId.length > 180) {
    return { status: 400, body: { ok: false, error: "Identificador do documento é obrigatório." } };
  }
  const employee = await resolveEmployeeRecord(env, database, token, profile);
  const employeeId = String(employee?.FuncionarioID || profile?.FuncionarioID || uid);
  const ip = extractRequestIp(request);
  const ua = String(request.headers.get("User-Agent") || "").slice(0, 300);
  const nowIsoStr = new Date().toISOString();

  // Deduplica aberturas repetidas nos últimos 30s
  const recent = await env.DB.prepare(
    `SELECT event_id, occurred_at FROM signature_events
     WHERE doc_id = ? AND employee_id = ? AND event_type = 'DOC_OPENED'
     ORDER BY occurred_at DESC LIMIT 1`,
  )
    .bind(docId, employeeId)
    .first();

  if (!recent || (Date.now() - Date.parse(recent.occurred_at)) > 30000) {
    await recordSignatureEvent(env, {
      docId,
      employeeId,
      eventType: "DOC_OPENED",
      actorUid: uid,
      ip,
      userAgent: ua,
      metadata: { title: String(body?.title || "").slice(0, 140) },
      occurredAt: nowIsoStr,
    });
  }

  const [events, acceptanceTerm] = await Promise.all([
    listDocEvents(env, docId),
    loadAcceptanceTerm(env, employeeId, employee),
  ]);
  const { channels } = buildAvailableChannels(env, employee, profile);

  return {
    status: 200,
    body: {
      ok: true,
      serverIp: ip,
      serverTime: nowIsoStr,
      employeeId,
      cpfMasked: maskCpfPartial(employee?.CPF || ""),
      channels,
      acceptanceTerm,
      events,
    },
  };
}

/**
 * GET /documents/acceptance-term
 * Consulta se o colaborador já assinou o Termo de Aceite de Assinatura Eletrônica (MP 2.200-2/2001).
 */
export async function handleAcceptanceTermStatus({ env, uid, profile, database, token }) {
  const employee = await resolveEmployeeRecord(env, database, token, profile);
  const employeeId = String(employee?.FuncionarioID || profile?.FuncionarioID || uid);
  const acceptanceTerm = await loadAcceptanceTerm(env, employeeId, employee);
  const { channels } = buildAvailableChannels(env, employee, profile);
  return {
    status: 200,
    body: {
      ok: true,
      employeeId,
      signerName: String(employee?.Nome || profile?.Nome || ""),
      cpfMasked: maskCpfPartial(employee?.CPF || ""),
      storeId: String(employee?.LojaID || profile?.LojaID || ""),
      storeName: String(employee?.NomeLoja || profile?.NomeLoja || "Grupo House 190"),
      acceptanceTerm,
      channels,
    },
  };
}

/**
 * POST /documents/otp/request
 * Gera e envia código OTP de 6 dígitos para o contato oficial do RH (WhatsApp ou E-mail).
 */
export async function handleOtpRequest({
  request,
  env,
  uid,
  profile,
  body,
  database,
  token,
  getGatewayConfig,
  sendWa = sendWhatsAppMessage,
  sendEmail = sendOtpEmail,
}) {
  const docId = String(body?.docId || body?.DocumentoID || "").trim();
  const docTitle = String(body?.docTitle || body?.Titulo || "Documento").trim().slice(0, 140);
  const requestedChannel = String(body?.channel || "whatsapp").trim().toLowerCase();
  if (!docId || docId.length > 180) {
    return { status: 400, body: { ok: false, error: "Identificador do documento é obrigatório." } };
  }
  if (!["whatsapp", "email"].includes(requestedChannel)) {
    return { status: 400, body: { ok: false, error: "Canal de autenticação inválido. Use whatsapp ou email." } };
  }

  const employee = await resolveEmployeeRecord(env, database, token, profile);
  const employeeId = String(employee?.FuncionarioID || profile?.FuncionarioID || "");
  if (!employeeId) {
    return { status: 403, body: { ok: false, error: "Cadastro de colaborador não localizado no RH." } };
  }

  // Confere propriedade do documento quando não for o Termo de Aceite
  if (docId !== ACCEPTANCE_TERM_DOC_ID && profile?.Perfil !== "Administrador") {
    const doc = await database(env, token, `tables/Documentos/${encodeURIComponent(docId)}`).catch(() => null);
    if (doc && doc.FuncionarioID && String(doc.FuncionarioID) !== employeeId) {
      return { status: 403, body: { ok: false, error: "Apenas o colaborador titular pode solicitar código para este documento." } };
    }
  }

  const ip = extractRequestIp(request);
  const ua = String(request.headers.get("User-Agent") || "").slice(0, 300);
  const nowMs = Date.now();
  const nowIsoStr = new Date(nowMs).toISOString();

  // Cooldown 45s e limite 6/hora
  const lastOtp = await env.DB.prepare(
    `SELECT created_at FROM signature_otps
     WHERE uid = ? AND doc_id = ?
     ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(uid, docId)
    .first();
  if (lastOtp) {
    const elapsed = nowMs - Date.parse(lastOtp.created_at);
    if (elapsed >= 0 && elapsed < OTP_COOLDOWN_MS) {
      const waitSec = Math.ceil((OTP_COOLDOWN_MS - elapsed) / 1000);
      return {
        status: 429,
        body: { ok: false, error: `Aguarde ${waitSec}s antes de solicitar um novo código.`, retryAfterSeconds: waitSec },
      };
    }
  }

  const oneHourAgo = new Date(nowMs - 3600000).toISOString();
  const hourCount = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM signature_otps WHERE uid = ? AND created_at >= ?`,
  )
    .bind(uid, oneHourAgo)
    .first();
  if (Number(hourCount?.n || 0) >= OTP_MAX_PER_HOUR) {
    return {
      status: 429,
      body: { ok: false, error: "Limite de códigos atingido nesta hora. Tente novamente mais tarde." },
    };
  }

  const { rawPhone, rawEmail } = buildAvailableChannels(env, employee, profile);
  let channel = requestedChannel;
  let destinationMasked = "";
  const code = generateSixDigitCode();

  if (channel === "whatsapp") {
    if (!rawPhone) {
      return {
        status: 400,
        body: {
          ok: false,
          error: "Nenhum telefone WhatsApp cadastrado no seu perfil do RH. Solicite o cadastro à gerência ou utilize o envio por e-mail.",
        },
      };
    }
    destinationMasked = maskPhone(rawPhone);
    const gw = getGatewayConfig ? await getGatewayConfig(env) : null;
    const waText = [
      "Grupo House 190 - Assinatura Eletrônica",
      `Código de confirmação: ${code}`,
      `Documento: ${docTitle}`,
      "Válido por 10 minutos. Não compartilhe este código.",
    ].join("\n");
    const waRes = await sendWa(env, {
      phone: rawPhone,
      text: waText,
      timeoutMs: 12000,
      gwConfig: gw,
      aiPrepared: true,
    });
    if (!waRes?.success) {
      return {
        status: 502,
        body: {
          ok: false,
          error: "Não foi possível enviar o código pelo WhatsApp no momento. Tente novamente em instantes.",
          details: waRes?.error || "whatsapp_delivery_failed",
        },
      };
    }
  } else {
    if (!rawEmail || !rawEmail.includes("@")) {
      return { status: 400, body: { ok: false, error: "Nenhum e-mail cadastrado no RH para este colaborador." } };
    }
    destinationMasked = maskEmail(rawEmail);
    const mailRes = await sendEmail(env, {
      to: rawEmail,
      name: employee?.Nome || profile?.Nome || "Colaborador",
      code,
      docTitle,
    });
    if (!mailRes?.success) {
      return {
        status: 502,
        body: {
          ok: false,
          error: mailRes?.error === "email_provider_not_configured"
            ? "O envio de código por e-mail não está ativado. Utilize o WhatsApp cadastrado no RH."
            : "Não foi possível enviar o código por e-mail no momento.",
        },
      };
    }
  }

  const secret = getSigningSecret(env);
  const otpId = generateRandomId("otp");
  const salt = generateRandomId("salt");
  const codeHash = await hmacHex(secret, `${otpId}|${salt}|${code}`);
  const expiresAt = nowMs + OTP_TTL_MS;

  await env.DB.prepare(
    `INSERT INTO signature_otps(otp_id, doc_id, employee_id, uid, channel, destination_masked, code_hash, salt, attempts, max_attempts, status, request_ip, request_ua, created_at, expires_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'sent', ?, ?, ?, ?)`,
  )
    .bind(
      otpId,
      docId,
      employeeId,
      uid,
      channel,
      destinationMasked,
      codeHash,
      salt,
      OTP_MAX_ATTEMPTS,
      ip,
      ua,
      nowIsoStr,
      expiresAt,
    )
    .run();

  await recordSignatureEvent(env, {
    docId,
    employeeId,
    eventType: "OTP_SENT",
    actorUid: uid,
    ip,
    userAgent: ua,
    metadata: { otpId, channel, destinationMasked },
    occurredAt: nowIsoStr,
  });

  return {
    status: 200,
    body: {
      ok: true,
      otpId,
      channel,
      destinationMasked,
      expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
      cooldownSeconds: Math.floor(OTP_COOLDOWN_MS / 1000),
      sentAt: nowIsoStr,
    },
  };
}

/**
 * POST /documents/otp/verify
 * Valida o código de 6 dígitos e emite um token de prova criptográfica de uso único.
 */
export async function handleOtpVerify({ request, env, uid, profile, body }) {
  const otpId = String(body?.otpId || "").trim();
  const docId = String(body?.docId || body?.DocumentoID || "").trim();
  const code = String(body?.code || "").replace(/\D/g, "");
  if (!otpId || !docId || code.length !== 6) {
    return { status: 400, body: { ok: false, error: "Informe o código numérico de 6 dígitos." } };
  }

  const row = await env.DB.prepare(
    `SELECT * FROM signature_otps WHERE otp_id = ? AND uid = ? AND doc_id = ?`,
  )
    .bind(otpId, uid, docId)
    .first();

  if (!row) {
    return { status: 404, body: { ok: false, error: "Solicitação de código não encontrada. Envie um novo código." } };
  }
  if (row.status === "consumed") {
    return { status: 409, body: { ok: false, error: "Este código já foi utilizado em uma assinatura." } };
  }
  if (row.status === "locked" || Number(row.attempts || 0) >= Number(row.max_attempts || OTP_MAX_ATTEMPTS)) {
    return { status: 423, body: { ok: false, error: "Número máximo de tentativas excedido. Solicite um novo código." } };
  }
  if (Date.now() > Number(row.expires_at || 0)) {
    await env.DB.prepare(`UPDATE signature_otps SET status = 'expired' WHERE otp_id = ?`).bind(otpId).run();
    return { status: 410, body: { ok: false, error: "Código expirado. Solicite um novo código." } };
  }

  const secret = getSigningSecret(env);
  const expectedHash = await hmacHex(secret, `${row.otp_id}|${row.salt}|${code}`);
  if (!constantTimeEqual(expectedHash, row.code_hash)) {
    const nextAttempts = Number(row.attempts || 0) + 1;
    const nextStatus = nextAttempts >= Number(row.max_attempts || OTP_MAX_ATTEMPTS) ? "locked" : "sent";
    await env.DB.prepare(`UPDATE signature_otps SET attempts = ?, status = ? WHERE otp_id = ?`)
      .bind(nextAttempts, nextStatus, otpId)
      .run();
    const left = Math.max(0, Number(row.max_attempts || OTP_MAX_ATTEMPTS) - nextAttempts);
    return {
      status: 401,
      body: {
        ok: false,
        error: left > 0
          ? `Código incorreto. Restam ${left} tentativa(s).`
          : "Código bloqueado por excesso de tentativas. Solicite um novo código.",
        attemptsRemaining: left,
      },
    };
  }

  const ip = extractRequestIp(request);
  const ua = String(request.headers.get("User-Agent") || "").slice(0, 300);
  const verifiedAt = new Date().toISOString();
  const proofNonce = generateRandomId("prf");
  const proofToken = `${otpId}.${proofNonce}.${await hmacHex(secret, `proof|${otpId}|${uid}|${docId}|${proofNonce}`)}`;
  const proofTokenHash = await hmacHex(secret, proofToken);

  await env.DB.prepare(
    `UPDATE signature_otps
     SET status = 'verified', verified_at = ?, verified_ip = ?, proof_token_hash = ?
     WHERE otp_id = ?`,
  )
    .bind(verifiedAt, ip, proofTokenHash, otpId)
    .run();

  await recordSignatureEvent(env, {
    docId,
    employeeId: row.employee_id,
    eventType: "OTP_VERIFIED",
    actorUid: uid,
    ip,
    userAgent: ua,
    metadata: { otpId, channel: row.channel, destinationMasked: row.destination_masked },
    occurredAt: verifiedAt,
  });

  const events = await listDocEvents(env, docId);
  const channelLabel = row.channel === "whatsapp" ? "WhatsApp" : "E-mail";
  return {
    status: 200,
    body: {
      ok: true,
      otpId,
      otpProofToken: proofToken,
      channel: row.channel,
      channelLabel,
      destinationMasked: row.destination_masked,
      authMethod: `Login autenticado + Código OTP via ${channelLabel} (${row.destination_masked})`,
      verifiedAt,
      serverIp: ip,
      events,
    },
  };
}

/**
 * POST /documents/seal
 * Valida prova OTP, aplica selo criptográfico PAdES (e-CNPJ A1 quando configurado),
 * grava prova permanente de 5+ anos no Vault D1 e devolve PDF final + hash autoritativo.
 */
export async function handleDocumentSeal({ request, env, uid, profile, body, database, token }) {
  const docId = String(body?.docId || body?.DocumentoID || "").trim();
  const signatureId = String(body?.signatureId || body?.AssinaturaID || "").trim();
  const validationCode = String(body?.validationCode || body?.CodigoValidacao || "").trim();
  const otpProofToken = String(body?.otpProofToken || "").trim();
  const pdfBase64 = String(body?.pdfBase64 || "").trim();
  const isAcceptanceTerm = Boolean(body?.isAcceptanceTerm || docId === ACCEPTANCE_TERM_DOC_ID);

  if (!docId || !validationCode || !pdfBase64) {
    return { status: 400, body: { ok: false, error: "Dados obrigatórios para selagem ausentes." } };
  }
  if (!otpProofToken) {
    return { status: 401, body: { ok: false, error: "Validação por código OTP é obrigatória antes de assinar." } };
  }

  const secret = getSigningSecret(env);
  const otpId = otpProofToken.split(".")[0];
  const otpRow = await env.DB.prepare(
    `SELECT * FROM signature_otps WHERE otp_id = ? AND uid = ? AND doc_id = ?`,
  )
    .bind(otpId, uid, docId)
    .first();

  if (!otpRow || otpRow.status !== "verified") {
    return { status: 401, body: { ok: false, error: "Código OTP inválido, expirado ou já utilizado. Solicite um novo código." } };
  }
  if (Date.now() > Number(otpRow.expires_at || 0) + 10 * 60 * 1000) {
    return { status: 410, body: { ok: false, error: "Janela de validação do código expirou. Solicite um novo código." } };
  }
  const tokenHash = await hmacHex(secret, otpProofToken);
  if (!constantTimeEqual(tokenHash, otpRow.proof_token_hash)) {
    return { status: 401, body: { ok: false, error: "Prova criptográfica do código OTP inválida." } };
  }

  const preSealBytes = base64ToUint8(pdfBase64);
  if (preSealBytes.length < 100 || Buffer.from(preSealBytes.slice(0, 5)).toString("latin1") !== "%PDF-") {
    return { status: 400, body: { ok: false, error: "PDF inválido enviado para selagem." } };
  }

  const hashPreSealSha256 = await sha256HexBytes(preSealBytes);
  const hashOriginalSha256 = String(body?.hashOriginalSha256 || hashPreSealSha256).trim();
  const storeId = String(body?.storeId || profile?.LojaID || "").trim();
  const storeName = String(body?.storeName || profile?.NomeLoja || "Grupo House 190").trim();
  const docTitle = String(body?.docTitle || (isAcceptanceTerm ? "Termo de Adesão à Assinatura Eletrônica" : "Documento")).trim().slice(0, 200);
  const docType = String(body?.docType || (isAcceptanceTerm ? "Termo de Aceite Eletrônico" : "Documento")).trim().slice(0, 80);
  const signerName = String(body?.signerName || profile?.Nome || "Colaborador").trim();
  const signerCpfMasked = maskCpfPartial(body?.signerCpf || "");
  const deviceInfo = String(body?.deviceInfo || "").slice(0, 200);
  const acceptanceTermId = String(body?.acceptanceTermId || "").trim();

  const ip = extractRequestIp(request);
  const ua = String(request.headers.get("User-Agent") || "").slice(0, 300);
  const signedAt = new Date().toISOString();
  const retentionUntil = addYearsIso(signedAt, RETENTION_YEARS);
  const channelLabel = otpRow.channel === "whatsapp" ? "WhatsApp" : "E-mail";
  const authMethod = `Login autenticado + Código OTP via ${channelLabel} (${otpRow.destination_masked})`;

  // Tenta aplicar selo criptográfico PAdES (e-CNPJ A1) se certificado configurado
  let finalBytes = preSealBytes;
  let hashFinalSha256 = hashPreSealSha256;
  let padesSigned = false;
  let padesMeta = null;

  const certConfig = resolveStoreCertificate(env, storeId, storeName);
  if (certConfig) {
    const padesResult = await signPdfPAdES({
      pdfBytes: preSealBytes,
      pfxBytes: certConfig.pfxBytes,
      passphrase: certConfig.passphrase,
      reason: `Assinatura eletronica validada (${validationCode}) - MP 2.200-2/2001`,
      location: storeName,
      signerName: storeName,
    });
    finalBytes = padesResult.signedPdfBytes;
    hashFinalSha256 = padesResult.sha256Hex;
    padesSigned = true;
    padesMeta = {
      subject: padesResult.certificate.subject,
      cnpj: padesResult.certificate.cnpj,
      issuer: padesResult.certificate.issuer,
      serialNumber: padesResult.certificate.serialNumber,
      validUntil: padesResult.certificate.validUntil,
    };
  }

  // Consome OTP atomicamente para impedir replay
  const consume = await env.DB.prepare(
    `UPDATE signature_otps SET status = 'consumed' WHERE otp_id = ? AND status = 'verified'`,
  )
    .bind(otpId)
    .run();
  if (!consume?.meta?.changes) {
    return { status: 409, body: { ok: false, error: "Este código OTP já foi consumido." } };
  }

  await recordSignatureEvent(env, {
    docId,
    employeeId: otpRow.employee_id,
    eventType: isAcceptanceTerm ? "TERMS_ACCEPTED" : "DOC_SIGNED",
    actorUid: uid,
    ip,
    userAgent: ua,
    metadata: {
      validationCode,
      authMethod,
      hashOriginalSha256,
      hashPreSealSha256,
      hashFinalSha256,
      acceptanceTermId,
    },
    occurredAt: signedAt,
  });

  if (padesSigned) {
    await recordSignatureEvent(env, {
      docId,
      employeeId: otpRow.employee_id,
      eventType: "PADES_SEALED",
      actorUid: uid,
      ip,
      userAgent: "Cloudflare Worker PAdES Signer",
      metadata: {
        subject: padesMeta.subject,
        cnpj: padesMeta.cnpj,
        issuer: padesMeta.issuer,
        hashFinalSha256,
      },
      occurredAt: new Date().toISOString(),
    });
  }

  const auditTrail = await listDocEvents(env, docId);
  const effectiveSigId = signatureId || generateRandomId("ASS");

  await env.DB.prepare(
    `INSERT INTO signature_vault(
      validation_code, signature_id, doc_id, employee_id, store_id, store_name,
      doc_title, doc_type, signer_name, signer_cpf_masked, auth_method,
      otp_channel, otp_destination_masked, otp_verified_at, acceptance_term_id,
      hash_original_sha256, hash_pre_seal_sha256, hash_final_sha256,
      pades_signed, pades_subject, pades_cnpj, pades_issuer, pades_serial, pades_valid_until,
      signed_at, signer_ip, signer_device, audit_trail_json, retention_until, created_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(validation_code) DO NOTHING`,
  )
    .bind(
      validationCode,
      effectiveSigId,
      docId,
      otpRow.employee_id,
      storeId,
      storeName,
      docTitle,
      docType,
      signerName,
      signerCpfMasked,
      authMethod,
      otpRow.channel,
      otpRow.destination_masked,
      otpRow.verified_at || signedAt,
      isAcceptanceTerm ? effectiveSigId : acceptanceTermId,
      hashOriginalSha256,
      hashPreSealSha256,
      hashFinalSha256,
      padesSigned ? 1 : 0,
      padesMeta?.subject || "",
      padesMeta?.cnpj || "",
      padesMeta?.issuer || "",
      padesMeta?.serialNumber || "",
      padesMeta?.validUntil || "",
      signedAt,
      ip,
      deviceInfo || ua.slice(0, 140),
      JSON.stringify(auditTrail),
      retentionUntil,
      signedAt,
    )
    .run();

  let termId = acceptanceTermId;
  if (isAcceptanceTerm) {
    termId = generateRandomId("TERM");
    await env.DB.prepare(
      `INSERT INTO signature_acceptance_terms(
        term_id, employee_id, uid, store_id, term_version, signer_name, signer_cpf_masked,
        otp_id, otp_channel, otp_destination_masked, term_text_sha256, signed_pdf_sha256,
        validation_code, drive_file_id, ip, user_agent, accepted_at, retention_until
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        termId,
        otpRow.employee_id,
        uid,
        storeId,
        ACCEPTANCE_TERM_VERSION,
        signerName,
        signerCpfMasked,
        otpId,
        otpRow.channel,
        otpRow.destination_masked,
        hashOriginalSha256,
        hashFinalSha256,
        validationCode,
        String(body?.driveFileId || ""),
        ip,
        ua,
        signedAt,
        retentionUntil,
      )
      .run();
  }

  return {
    status: 200,
    body: {
      ok: true,
      validationCode,
      signatureId: effectiveSigId,
      termId,
      sealedPdfBase64: padesSigned ? uint8ToBase64(finalBytes) : "",
      hashOriginalSha256,
      hashPreSealSha256,
      hashFinalSha256,
      padesSigned,
      padesMeta,
      authMethod,
      otpChannel: otpRow.channel,
      otpDestinationMasked: otpRow.destination_masked,
      otpVerifiedAt: otpRow.verified_at || signedAt,
      serverIp: ip,
      signedAt,
      retentionUntil,
      auditTrail,
    },
  };
}

/**
 * GET/POST /documents/verify (PÚBLICO — sem exigir login, com rate limit)
 * Permite que perito, juiz, contador ou colaborador escaneie o QR Code ou informe código/SHA-256.
 */
export async function handlePublicVerify({ request, env, url, body, database, googleToken }) {
  const ip = extractRequestIp(request);
  const bucket = Math.floor(Date.now() / 60000);
  const rateKey = `doc_verify:${ip}`;
  try {
    const rate = await env.DB.prepare(
      `INSERT INTO integrity_limits(rate_key, bucket, attempts) VALUES(?, ?, 1)
       ON CONFLICT(rate_key, bucket) DO UPDATE SET attempts = attempts + 1
       RETURNING attempts`,
    )
      .bind(rateKey, bucket)
      .first();
    if (Number(rate?.attempts || 0) > 30) {
      return { status: 429, body: { ok: false, error: "Muitas consultas de verificação. Tente novamente em 1 minuto." } };
    }
  } catch (_) {}

  const rawTerm = String(
    url?.searchParams?.get("code") ||
    url?.searchParams?.get("hash") ||
    url?.searchParams?.get("q") ||
    body?.code ||
    body?.hash ||
    body?.term ||
    "",
  ).trim();

  if (!rawTerm || rawTerm.length < 4 || rawTerm.length > 128) {
    return { status: 400, body: { ok: false, error: "Informe um código de validação (ex: VAL-2026-XXXX) ou Hash SHA-256 completo." } };
  }

  const upper = rawTerm.toUpperCase();
  const lower = rawTerm.toLowerCase();

  const row = await env.DB.prepare(
    `SELECT * FROM signature_vault
     WHERE UPPER(validation_code) = ?
        OR LOWER(hash_final_sha256) = ?
        OR LOWER(hash_pre_seal_sha256) = ?
        OR LOWER(hash_original_sha256) = ?
     LIMIT 1`,
  )
    .bind(upper, lower, lower, lower)
    .first();

  if (row) {
    const matchedBy =
      String(row.validation_code).toUpperCase() === upper ? "codigo_validacao"
        : String(row.hash_final_sha256).toLowerCase() === lower ? "hash_final_sha256"
          : String(row.hash_pre_seal_sha256).toLowerCase() === lower ? "hash_pre_selo_sha256"
            : "hash_original_sha256";
    return {
      status: 200,
      body: {
        ok: true,
        valido: true,
        matchedBy,
        assinatura: {
          codigoValidacao: row.validation_code,
          titulo: row.doc_title,
          tipo: row.doc_type,
          unidade: row.store_name,
          nomeSignatario: row.signer_name,
          cpfParcial: row.signer_cpf_masked,
          metodoAutenticacao: row.auth_method,
          otpCanal: row.otp_channel || "",
          otpDestinoMascarado: row.otp_destination_masked || "",
          otpVerificadoEm: row.otp_verified_at || "",
          termoAceiteVinculado: row.acceptance_term_id || "",
          assinadoEm: row.signed_at,
          hashOriginalSha256: row.hash_original_sha256,
          hashPreSeloSha256: row.hash_pre_seal_sha256,
          hashFinalSha256: row.hash_final_sha256,
          padesAssinado: Boolean(row.pades_signed),
          padesEmpresa: row.pades_subject || "",
          padesCnpj: row.pades_cnpj || "",
          padesEmissor: row.pades_issuer || "",
          padesValidoAte: row.pades_valid_until || "",
          enderecoIp: row.signer_ip || "",
          dispositivo: row.signer_device || "",
          retencaoMinimaAte: row.retention_until,
          trilhaAuditoria: safeParseJson(row.audit_trail_json, []),
        },
      },
    };
  }

  // Fallback para documentos legados assinados antes da migração para signature_vault
  if (database && googleToken) {
    try {
      const tok = await googleToken(env);
      const legacySigs = await database(env, tok, "tables/DocumentosAssinaturas").catch(() => ({}));
      const found = Object.values(legacySigs || {}).find(
        (s) =>
          s &&
          (String(s.CodigoValidacao || "").toUpperCase() === upper ||
            String(s.HashDocumentoFinalSHA256 || "").toLowerCase() === lower ||
            String(s.HashOriginalSHA256 || "").toLowerCase() === lower),
      );
      if (found) {
        return {
          status: 200,
          body: {
            ok: true,
            valido: true,
            legado: true,
            assinatura: {
              codigoValidacao: found.CodigoValidacao || "",
              titulo: found.TituloDocumento || "Documento Assinado (Registro Histórico)",
              tipo: found.TipoDocumento || "Documento",
              unidade: found.NomeLoja || found.LojaID || "Grupo House 190",
              nomeSignatario: found.NomeSignatario || "",
              cpfParcial: maskCpfPartial(found.CPFSignatario || ""),
              metodoAutenticacao: found.MetodoAutenticacao || "Login autenticado no aplicativo oficial",
              otpCanal: found.OtpCanal || "",
              otpDestinoMascarado: found.OtpDestinoMascarado || "",
              otpVerificadoEm: found.OtpVerificadoEm || "",
              termoAceiteVinculado: found.TermoAceiteAssinaturaID || "",
              assinadoEm: found.DataHoraAssinatura || "",
              hashOriginalSha256: found.HashOriginalSHA256 || "",
              hashPreSeloSha256: found.HashPreSeloSHA256 || "",
              hashFinalSha256: found.HashDocumentoFinalSHA256 || "",
              padesAssinado: Boolean(found.PAdESAssinado),
              padesEmpresa: found.PAdESSubject || "",
              padesCnpj: found.PAdESCnpj || "",
              padesEmissor: found.PAdESIssuer || "",
              padesValidoAte: found.PAdESValidUntil || "",
              enderecoIp: found.EnderecoIP || "",
              dispositivo: found.DispositivoInfo || "",
              retencaoMinimaAte: found.RetencaoMinimaAte || addYearsIso(found.DataHoraAssinatura),
              trilhaAuditoria: Array.isArray(found.TrilhaAuditoria) ? found.TrilhaAuditoria : [],
            },
          },
        };
      }
    } catch (_) {}
  }

  return {
    status: 200,
    body: {
      ok: true,
      valido: false,
      mensagem: "Nenhum documento assinado foi localizado com este código de validação ou Hash SHA-256.",
    },
  };
}

/**
 * GET /documents/pades-status (Admin-only)
 */
export function handlePadesStatus({ env, profile }) {
  if (profile?.Perfil !== "Administrador") {
    return { status: 403, body: { ok: false, error: "forbidden" } };
  }
  return {
    status: 200,
    body: {
      ok: true,
      ...listConfiguredCertificatesStatus(env),
    },
  };
}
