import test from "node:test";
import assert from "node:assert/strict";
import forge from "node-forge";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  inspectPfxMetadata,
  signPdfPAdES,
  verifyPdfPAdESStructure,
  resolveStoreCertificate,
  listConfiguredCertificatesStatus,
} from "../src/pades-signer.js";
import {
  ACCEPTANCE_TERM_DOC_ID,
  maskCpfPartial,
  maskPhone,
  maskEmail,
  handleDocumentOpen,
  handleOtpRequest,
  handleOtpVerify,
  handleDocumentSeal,
  handlePublicVerify,
  handleAcceptanceTermStatus,
} from "../src/document-signing-worker.js";

function createTestPfx({ cn = "HOUSE BURGUER 190 HAMBURGUERIA LTDA:12345678000199", passphrase = "test-pass-123", expired = false } = {}) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "0123456789ABCDEF";
  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - (expired ? 400 : 10) * 86400000);
  cert.validity.notAfter = new Date(now.getTime() + (expired ? -5 : 365) * 86400000);
  const attrs = [
    { name: "commonName", value: cn },
    { name: "organizationName", value: "Grupo House 190" },
    { name: "countryName", value: "BR" },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: "basicConstraints", cA: false },
    { name: "keyUsage", digitalSignature: true, nonRepudiation: true },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], passphrase, { algorithm: "3des" });
  const p12Der = forge.asn1.toDer(p12Asn1).getBytes();
  return Buffer.from(p12Der, "binary");
}

async function createSamplePdf() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText("Holerite de Teste - Grupo House 190", { x: 50, y: 760, size: 14, font });
  return await doc.save();
}

function createFakeD1() {
  const tables = {
    signature_otps: new Map(),
    signature_events: [],
    signature_vault: new Map(),
    signature_acceptance_terms: new Map(),
    integrity_limits: new Map(),
  };

  return {
    tables,
    prepare(sql) {
      let bound = [];
      return {
        bind(...args) {
          bound = args;
          return this;
        },
        async run() {
          const s = sql.replace(/\s+/g, " ").trim();
          if (s.startsWith("INSERT INTO signature_otps")) {
            const [otp_id, doc_id, employee_id, uid, channel, destination_masked, code_hash, salt, max_attempts, request_ip, request_ua, created_at, expires_at] = bound;
            tables.signature_otps.set(otp_id, {
              otp_id, doc_id, employee_id, uid, channel, destination_masked, code_hash, salt,
              attempts: 0, max_attempts, status: "sent", request_ip, request_ua, created_at, expires_at,
              verified_at: null, verified_ip: null, proof_token_hash: null,
            });
            return { meta: { changes: 1 } };
          }
          if (s.startsWith("UPDATE signature_otps SET attempts")) {
            const [attempts, status, otp_id] = bound;
            const r = tables.signature_otps.get(otp_id);
            if (!r) return { meta: { changes: 0 } };
            r.attempts = attempts;
            r.status = status;
            return { meta: { changes: 1 } };
          }
          if (s.startsWith("UPDATE signature_otps SET status = 'verified'")) {
            const [verified_at, verified_ip, proof_token_hash, otp_id] = bound;
            const r = tables.signature_otps.get(otp_id);
            if (!r) return { meta: { changes: 0 } };
            r.status = "verified";
            r.verified_at = verified_at;
            r.verified_ip = verified_ip;
            r.proof_token_hash = proof_token_hash;
            return { meta: { changes: 1 } };
          }
          if (s.startsWith("UPDATE signature_otps SET status = 'consumed'")) {
            const [otp_id] = bound;
            const r = tables.signature_otps.get(otp_id);
            if (!r || r.status !== "verified") return { meta: { changes: 0 } };
            r.status = "consumed";
            return { meta: { changes: 1 } };
          }
          if (s.startsWith("UPDATE signature_otps SET status = 'expired'")) {
            const [otp_id] = bound;
            const r = tables.signature_otps.get(otp_id);
            if (r) r.status = "expired";
            return { meta: { changes: 1 } };
          }
          if (s.startsWith("INSERT INTO signature_events")) {
            const [event_id, doc_id, employee_id, event_type, actor_uid, ip, user_agent, metadata_json, occurred_at] = bound;
            tables.signature_events.push({ event_id, doc_id, employee_id, event_type, actor_uid, ip, user_agent, metadata_json, occurred_at });
            return { meta: { changes: 1 } };
          }
          if (s.startsWith("INSERT INTO signature_vault")) {
            const [
              validation_code, signature_id, doc_id, employee_id, store_id, store_name,
              doc_title, doc_type, signer_name, signer_cpf_masked, auth_method,
              otp_channel, otp_destination_masked, otp_verified_at, acceptance_term_id,
              hash_original_sha256, hash_pre_seal_sha256, hash_final_sha256,
              pades_signed, pades_subject, pades_cnpj, pades_issuer, pades_serial, pades_valid_until,
              signed_at, signer_ip, signer_device, audit_trail_json, retention_until, created_at,
            ] = bound;
            if (!tables.signature_vault.has(validation_code)) {
              tables.signature_vault.set(validation_code, {
                validation_code, signature_id, doc_id, employee_id, store_id, store_name,
                doc_title, doc_type, signer_name, signer_cpf_masked, auth_method,
                otp_channel, otp_destination_masked, otp_verified_at, acceptance_term_id,
                hash_original_sha256, hash_pre_seal_sha256, hash_final_sha256,
                pades_signed, pades_subject, pades_cnpj, pades_issuer, pades_serial, pades_valid_until,
                signed_at, signer_ip, signer_device, audit_trail_json, retention_until, created_at,
              });
            }
            return { meta: { changes: 1 } };
          }
          if (s.startsWith("INSERT INTO signature_acceptance_terms")) {
            const [
              term_id, employee_id, uid, store_id, term_version, signer_name, signer_cpf_masked,
              otp_id, otp_channel, otp_destination_masked, term_text_sha256, signed_pdf_sha256,
              validation_code, drive_file_id, ip, user_agent, accepted_at, retention_until,
            ] = bound;
            tables.signature_acceptance_terms.set(term_id, {
              term_id, employee_id, uid, store_id, term_version, signer_name, signer_cpf_masked,
              otp_id, otp_channel, otp_destination_masked, term_text_sha256, signed_pdf_sha256,
              validation_code, drive_file_id, ip, user_agent, accepted_at, retention_until,
            });
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        },
        async first() {
          const s = sql.replace(/\s+/g, " ").trim();
          if (s.startsWith("INSERT INTO integrity_limits")) {
            const [k, b] = bound;
            const key = `${k}|${b}`;
            const next = (tables.integrity_limits.get(key) || 0) + 1;
            tables.integrity_limits.set(key, next);
            return { attempts: next };
          }
          if (s.includes("FROM signature_events") && s.includes("DOC_OPENED")) {
            const [doc_id, employee_id] = bound;
            return [...tables.signature_events]
              .reverse()
              .find((e) => e.doc_id === doc_id && e.employee_id === employee_id && e.event_type === "DOC_OPENED") || null;
          }
          if (s.includes("FROM signature_acceptance_terms")) {
            const [employee_id] = bound;
            return [...tables.signature_acceptance_terms.values()]
              .filter((r) => r.employee_id === employee_id)
              .sort((a, b) => b.accepted_at.localeCompare(a.accepted_at))[0] || null;
          }
          if (s.includes("SELECT created_at FROM signature_otps")) {
            const [uid, doc_id] = bound;
            return [...tables.signature_otps.values()]
              .filter((r) => r.uid === uid && r.doc_id === doc_id)
              .sort((a, b) => b.created_at.localeCompare(a.created_at))[0] || null;
          }
          if (s.includes("SELECT COUNT(*) AS n FROM signature_otps")) {
            const [uid, since] = bound;
            const n = [...tables.signature_otps.values()].filter((r) => r.uid === uid && r.created_at >= since).length;
            return { n };
          }
          if (s.includes("SELECT * FROM signature_otps WHERE otp_id")) {
            const [otp_id, uid, doc_id] = bound;
            const r = tables.signature_otps.get(otp_id);
            return r && r.uid === uid && r.doc_id === doc_id ? r : null;
          }
          if (s.includes("SELECT * FROM signature_vault")) {
            const [upper, lower1, lower2, lower3] = bound;
            for (const r of tables.signature_vault.values()) {
              if (
                r.validation_code.toUpperCase() === upper ||
                r.hash_final_sha256.toLowerCase() === lower1 ||
                r.hash_pre_seal_sha256.toLowerCase() === lower2 ||
                r.hash_original_sha256.toLowerCase() === lower3
              ) {
                return r;
              }
            }
            return null;
          }
          return null;
        },
        async all() {
          const s = sql.replace(/\s+/g, " ").trim();
          if (s.includes("FROM signature_events")) {
            const [doc_id] = bound;
            return {
              results: tables.signature_events
                .filter((e) => e.doc_id === doc_id)
                .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at)),
            };
          }
          return { results: [] };
        },
      };
    },
  };
}

test("PAdES e-CNPJ A1: assina PDF com PKCS#7/ByteRange valido, extrai CNPJ e bloqueia certificado expirado", async () => {
  const pfxBytes = createTestPfx({ passphrase: "segredo-house" });
  const meta = inspectPfxMetadata(pfxBytes, "segredo-house");
  assert.equal(meta.cnpj, "12.345.678/0001-99");
  assert.equal(meta.expired, false);
  assert.ok(meta.daysRemaining > 300);

  const samplePdf = await createSamplePdf();
  const signed = await signPdfPAdES({
    pdfBytes: samplePdf,
    pfxBytes,
    passphrase: "segredo-house",
    reason: "Teste juridico MP 2.200-2",
    location: "Teixeira de Freitas",
  });

  assert.match(signed.sha256Hex, /^[a-f0-9]{64}$/);
  assert.ok(signed.signedPdfBytes.length > samplePdf.length);

  const verified = verifyPdfPAdESStructure(signed.signedPdfBytes);
  assert.equal(verified.valid, true, verified.reason);
  assert.equal(verified.subFilter, "ETSI.CAdES.detached");
  assert.equal(verified.hasSigningCertificateV2, true);
  assert.equal(verified.coversFullDocument, true);
  assert.equal(verified.certificateCount, 1);
  assert.match(verified.subject, /HOUSE BURGUER 190/);

  // Certificado expirado deve ser bloqueado
  const expiredPfx = createTestPfx({ passphrase: "old", expired: true });
  await assert.rejects(
    signPdfPAdES({ pdfBytes: samplePdf, pfxBytes: expiredPfx, passphrase: "old" }),
    /expirado/i,
  );

  // Resolucao por LojaID via ECNPJ_CERTS_JSON
  const env = {
    ECNPJ_CERTS_JSON: JSON.stringify({
      "loja-tx": { pfxBase64: pfxBytes.toString("base64"), passphrase: "segredo-house" },
    }),
  };
  assert.ok(resolveStoreCertificate(env, "loja-tx"));
  assert.equal(resolveStoreCertificate(env, "loja-inexistente"), null);
  const status = listConfiguredCertificatesStatus(env);
  assert.equal(status.configured, true);
  assert.equal(status.certificates[0].cnpj, "12.345.678/0001-99");

  // Resolucao por segredos dedicados (com suporte a split _B64 + _B64_2 e isolamento estrito por CNPJ)
  const b64Full = pfxBytes.toString("base64");
  const splitEnv = {
    ECNPJ_CERT_TEIXEIRA_B64: b64Full.slice(0, 2000),
    ECNPJ_CERT_TEIXEIRA_B64_2: b64Full.slice(2000),
    ECNPJ_CERT_TEIXEIRA_PASS: "segredo-house",
  };
  const resolvedTx = resolveStoreCertificate(splitEnv, "7b8ea21a-d017-4a0f-a517-f54dd16c9087", "House Burguer 190");
  assert.ok(resolvedTx);
  assert.equal(inspectPfxMetadata(resolvedTx.pfxBytes, resolvedTx.passphrase).cnpj, "12.345.678/0001-99");
  // Loja conhecida sem certificado proprio NAO pode herdar CNPJ de outra loja
  assert.equal(resolveStoreCertificate(splitEnv, "97595134-05f0-4b1f-b99f-a97c544b2866", "House Burguer 190"), null);
  const splitStatus = listConfiguredCertificatesStatus(splitEnv);
  assert.equal(splitStatus.configured, true);
  assert.equal(splitStatus.certificates.length, 1);
  assert.equal(splitStatus.certificates[0].scope, "7b8ea21a-d017-4a0f-a517-f54dd16c9087");
});

test("Mascaramento LGPD: CPF parcial, telefone e e-mail", () => {
  assert.equal(maskCpfPartial("123.456.789-01"), "***.456.789-**");
  assert.equal(maskCpfPartial("12345678901"), "***.456.789-**");
  assert.equal(maskPhone("73999687511"), "(73) *****-7511");
  assert.equal(maskEmail("clarisse@gmail.com"), "cl***@gmail.com");
});

test("Fluxo completo: abertura -> OTP WhatsApp -> verificacao -> selagem PAdES -> guarda 5 anos -> verificacao publica sem login", async () => {
  const db = createFakeD1();
  const pfxBytes = createTestPfx({ passphrase: "pass" });
  const env = {
    DB: db,
    SIGNATURE_OTP_SECRET: "hmac-secret-test-key",
    WA_ENABLED: "true",
    ECNPJ_PFX_B64: pfxBytes.toString("base64"),
    ECNPJ_PFX_PASS: "pass",
  };
  const fakeDbRead = async (_env, _tok, path) => {
    if (path === "tables/Funcionarios") {
      return {
        "emp-1": {
          FuncionarioID: "emp-1",
          Nome: "Clarisse Dias",
          CPF: "123.456.789-01",
          Email: "clarisse@gmail.com",
          Telefone: "73999687511",
          LojaID: "loja-tx",
          NomeLoja: "House Burguer 190 Hamburgueria LTDA",
        },
      };
    }
    if (path.startsWith("tables/Documentos/")) {
      return {
        DocumentoID: "DOC-100",
        FuncionarioID: "emp-1",
        LojaID: "loja-tx",
        Status: "Pendente",
      };
    }
    return {};
  };

  const req = new Request("https://worker.test/documents/open", {
    method: "POST",
    headers: { "CF-Connecting-IP": "187.44.12.90", "User-Agent": "Mozilla/5.0 iPhone" },
  });
  const profile = { FuncionarioID: "emp-1", Nome: "Clarisse Dias", Email: "clarisse@gmail.com", LojaID: "loja-tx", Perfil: "Funcionário" };

  // 1. Abertura do documento
  const openRes = await handleDocumentOpen({
    request: req, env, uid: "uid-1", profile,
    body: { docId: "DOC-100", title: "Holerite Dezembro 2026" },
    database: fakeDbRead, token: "tok",
  });
  assert.equal(openRes.status, 200);
  assert.equal(openRes.body.serverIp, "187.44.12.90");
  assert.equal(openRes.body.cpfMasked, "***.456.789-**");
  assert.equal(openRes.body.acceptanceTerm.accepted, false);
  assert.equal(openRes.body.channels[0].channel, "whatsapp");
  assert.equal(openRes.body.channels[0].destinationMasked, "(73) *****-7511");
  assert.equal(openRes.body.events.length, 1);
  assert.equal(openRes.body.events[0].eventType, "DOC_OPENED");

  // 2. Solicitar OTP no WhatsApp do RH
  let sentCode = "";
  const otpReqRes = await handleOtpRequest({
    request: req, env, uid: "uid-1", profile,
    body: { docId: "DOC-100", docTitle: "Holerite Dezembro 2026", channel: "whatsapp" },
    database: fakeDbRead, token: "tok",
    sendWa: async (_env, { phone, text }) => {
      assert.equal(phone, "5573999687511");
      const m = text.match(/Código de confirmação:\s*(\d{6})/);
      assert.ok(m, "Mensagem WA deve conter código de 6 dígitos");
      sentCode = m[1];
      return { success: true };
    },
  });
  assert.equal(otpReqRes.status, 200);
  assert.ok(otpReqRes.body.otpId);
  assert.equal(sentCode.length, 6);

  // Cooldown 45s impede spam imediato
  const spamRes = await handleOtpRequest({
    request: req, env, uid: "uid-1", profile,
    body: { docId: "DOC-100", channel: "whatsapp" },
    database: fakeDbRead, token: "tok",
    sendWa: async () => ({ success: true }),
  });
  assert.equal(spamRes.status, 429);

  // 3. Codigo errado falha com 401; codigo correto emite otpProofToken
  const wrongRes = await handleOtpVerify({
    request: req, env, uid: "uid-1", profile,
    body: { otpId: otpReqRes.body.otpId, docId: "DOC-100", code: sentCode === "000000" ? "111111" : "000000" },
  });
  assert.equal(wrongRes.status, 401);

  const okVerifyRes = await handleOtpVerify({
    request: req, env, uid: "uid-1", profile,
    body: { otpId: otpReqRes.body.otpId, docId: "DOC-100", code: sentCode },
  });
  assert.equal(okVerifyRes.status, 200);
  assert.ok(okVerifyRes.body.otpProofToken);
  assert.match(okVerifyRes.body.authMethod, /WhatsApp/);

  // 4. Selagem PAdES + Vault permanente 5 anos
  const pdfBytes = await createSamplePdf();
  const sealRes = await handleDocumentSeal({
    request: req, env, uid: "uid-1", profile,
    body: {
      docId: "DOC-100",
      signatureId: "ASS_doc100",
      validationCode: "VAL-2026-TEST99",
      otpProofToken: okVerifyRes.body.otpProofToken,
      pdfBase64: Buffer.from(pdfBytes).toString("base64"),
      hashOriginalSha256: "a".repeat(64),
      storeId: "loja-tx",
      storeName: "House Burguer 190 Hamburgueria LTDA",
      docTitle: "Holerite Dezembro 2026",
      docType: "Holerite",
      signerName: "Clarisse Dias",
      signerCpf: "123.456.789-01",
      acceptanceTermId: "TERM_001",
    },
    database: fakeDbRead, token: "tok",
  });
  assert.equal(sealRes.status, 200);
  assert.equal(sealRes.body.padesSigned, true);
  assert.equal(sealRes.body.padesMeta.cnpj, "12.345.678/0001-99");
  assert.ok(sealRes.body.sealedPdfBase64);
  assert.notEqual(sealRes.body.hashPreSealSha256, sealRes.body.hashFinalSha256);
  // Retencao minima de 5 anos
  const retYear = Number(sealRes.body.retentionUntil.slice(0, 4));
  assert.ok(retYear >= new Date().getUTCFullYear() + 5);

  // Replay do mesmo OTP deve ser rejeitado
  const replayRes = await handleDocumentSeal({
    request: req, env, uid: "uid-1", profile,
    body: {
      docId: "DOC-100",
      validationCode: "VAL-2026-REPLAY",
      otpProofToken: okVerifyRes.body.otpProofToken,
      pdfBase64: Buffer.from(pdfBytes).toString("base64"),
    },
    database: fakeDbRead, token: "tok",
  });
  assert.equal(replayRes.status, 401);

  // 5. Verificacao PUBLICA (sem login) por codigo E por hash final SHA-256
  const pubByCode = await handlePublicVerify({
    request: new Request("https://worker.test/documents/verify?code=VAL-2026-TEST99", {
      headers: { "CF-Connecting-IP": "200.10.20.30" },
    }),
    env,
    url: new URL("https://worker.test/documents/verify?code=VAL-2026-TEST99"),
    body: {},
  });
  assert.equal(pubByCode.status, 200);
  assert.equal(pubByCode.body.valido, true);
  assert.equal(pubByCode.body.assinatura.cpfParcial, "***.456.789-**");
  assert.equal(pubByCode.body.assinatura.padesAssinado, true);
  assert.equal(pubByCode.body.assinatura.padesCnpj, "12.345.678/0001-99");
  assert.equal(pubByCode.body.assinatura.hashOriginalSha256, "a".repeat(64));
  assert.equal(pubByCode.body.assinatura.hashFinalSha256, sealRes.body.hashFinalSha256);
  assert.ok(pubByCode.body.assinatura.trilhaAuditoria.length >= 4);

  const pubByHash = await handlePublicVerify({
    request: new Request(`https://worker.test/documents/verify?hash=${sealRes.body.hashFinalSha256}`, {
      headers: { "CF-Connecting-IP": "200.10.20.30" },
    }),
    env,
    url: new URL(`https://worker.test/documents/verify?hash=${sealRes.body.hashFinalSha256}`),
    body: {},
  });
  assert.equal(pubByHash.body.valido, true);
  assert.equal(pubByHash.body.matchedBy, "hash_final_sha256");

  // 6. Termo de aceite unico MP 2.200-2
  let termCode = "";
  const termOtp = await handleOtpRequest({
    request: req, env, uid: "uid-1", profile,
    body: { docId: ACCEPTANCE_TERM_DOC_ID, docTitle: "Termo de Aceite", channel: "whatsapp" },
    database: fakeDbRead, token: "tok",
    sendWa: async (_e, { text }) => { termCode = text.match(/(\d{6})/)[1]; return { success: true }; },
  });
  const termVer = await handleOtpVerify({
    request: req, env, uid: "uid-1", profile,
    body: { otpId: termOtp.body.otpId, docId: ACCEPTANCE_TERM_DOC_ID, code: termCode },
  });
  const termSeal = await handleDocumentSeal({
    request: req, env, uid: "uid-1", profile,
    body: {
      docId: ACCEPTANCE_TERM_DOC_ID,
      validationCode: "VAL-2026-TERM01",
      otpProofToken: termVer.body.otpProofToken,
      pdfBase64: Buffer.from(pdfBytes).toString("base64"),
      isAcceptanceTerm: true,
      storeId: "loja-tx",
      storeName: "House Burguer 190",
      signerName: "Clarisse Dias",
      signerCpf: "123.456.789-01",
    },
    database: fakeDbRead, token: "tok",
  });
  assert.equal(termSeal.status, 200);
  assert.ok(termSeal.body.termId.startsWith("TERM_"));

  const statusAfter = await handleAcceptanceTermStatus({ env, uid: "uid-1", profile, database: fakeDbRead, token: "tok" });
  assert.equal(statusAfter.body.acceptanceTerm.accepted, true);
  assert.equal(statusAfter.body.acceptanceTerm.termId, termSeal.body.termId);
});
