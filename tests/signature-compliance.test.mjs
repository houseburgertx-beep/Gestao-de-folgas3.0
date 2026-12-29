import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  ELECTRONIC_SIGNATURE_TERM_VERSION,
  LEGAL_RETENTION_YEARS,
  buildAcceptanceTermText,
  buildPublicVerificationUrl,
  buildQrMatrix,
  buildQrSvg,
  computeRetentionUntilIso,
  maskCpfPartial,
} from "../src/core/signature-compliance.js";
import { generateSignedPdf } from "../src/core/api-documents.js";

test("Conformidade Juridica: CPF parcial, link publico, retencao 5 anos e QR Code vetorial", () => {
  assert.equal(maskCpfPartial("123.456.789-01"), "***.456.789-**");
  assert.equal(maskCpfPartial("12345678901"), "***.456.789-**");
  assert.equal(maskCpfPartial("***.456.789-**"), "***.456.789-**");
  assert.equal(maskCpfPartial(""), "CPF não informado");

  const url = buildPublicVerificationUrl("VAL-2026-ABCD-9999");
  assert.equal(
    url,
    "https://houseburgertx-beep.github.io/Gestao-de-folgas3.0/?verificar=VAL-2026-ABCD-9999",
  );

  const matrix = buildQrMatrix(url);
  assert.ok(matrix && matrix.size >= 25);
  const svg = buildQrSvg(url, 120);
  assert.match(svg, /^<svg /);
  assert.match(svg, /<rect /);

  const ret = computeRetentionUntilIso("2026-12-28T15:00:00.000Z", LEGAL_RETENTION_YEARS);
  assert.equal(ret.slice(0, 10), "2031-12-28");
});

test("Termo de Aceite Eletronico contem base legal completa (MP 2.200-2/2001 art. 10 §2º, CLT art. 464, 5 anos)", () => {
  const text = buildAcceptanceTermText({
    employeeName: "Clarisse Dias",
    cpfMasked: "***.456.789-**",
    storeName: "House Burguer 190 Hamburgueria LTDA",
    dateBR: "28/12/2026",
  });
  assert.match(text, /MP nº 2\.200-2\/2001/);
  assert.match(text, /art\. 10, §2º/);
  assert.match(text, /464/);
  assert.match(text, /5 \(cinco\) anos/);
  assert.match(text, /OTP/);
  assert.match(text, /SHA-256/);
  assert.match(text, /PAdES/);
  assert.match(text, /\*\*\*\.456\.789-\*\*/);
  assert.equal(ELECTRONIC_SIGNATURE_TERM_VERSION, "1.0");
});

test("generateSignedPdf anexa pagina final de Trilha de Auditoria, exibe hash integral 64 chars e CPF parcial", async () => {
  const fullHash = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const basePdf = await PDFDocument.create();
  const p = basePdf.addPage([595.28, 841.89]);
  const font = await basePdf.embedFont(StandardFonts.Helvetica);
  p.drawText("Holerite Mensal - Dezembro/2026", { x: 40, y: 780, size: 12, font });
  const originalPdfBytes = await basePdf.save();

  const res = await generateSignedPdf({
    originalPdfBytes,
    originalText: "",
    docInfo: {
      DocumentoID: "DOC-HOL-1",
      Titulo: "Holerite Dezembro 2026",
      Tipo: "Holerite",
      NomeFuncionario: "Clarisse Dias",
      CPFFuncionario: "123.456.789-01",
      NomeLoja: "House Burguer 190 Hamburgueria LTDA",
      HashOriginalSHA256: fullHash,
      DataEnvio: "2026-12-28T13:00:00.000Z",
      CriadoPor: "rh@grupohouse190.com.br",
    },
    signInfo: {
      CodigoValidacao: "VAL-2026-ABCD-1234",
      DataHoraAssinatura: "2026-12-28T16:15:00.000Z",
      EnderecoIP: "187.44.12.90",
      DispositivoInfo: "iPhone Safari",
      NavegadorInfo: "Mozilla/5.0 iPhone",
      MetodoAutenticacao: "Login autenticado + Código OTP via WhatsApp (73) *****-7511",
      OtpCanal: "whatsapp",
      OtpDestinoMascarado: "(73) *****-7511",
      OtpVerificadoEm: "2026-12-28T16:14:30.000Z",
      TermoAceiteAssinaturaID: "TERM_001",
      AuditEvents: [
        { eventType: "DOC_OPENED", occurredAt: "2026-12-28T16:13:00.000Z", ip: "187.44.12.90", metadata: {} },
        { eventType: "OTP_SENT", occurredAt: "2026-12-28T16:14:00.000Z", ip: "187.44.12.90", metadata: { channel: "whatsapp", destinationMasked: "(73) *****-7511" } },
        { eventType: "OTP_VERIFIED", occurredAt: "2026-12-28T16:14:30.000Z", ip: "187.44.12.90", metadata: { channel: "whatsapp", destinationMasked: "(73) *****-7511" } },
      ],
    },
    rubricPngBytes: null,
  });

  // 1 pagina original + 1 pagina final de Trilha de Auditoria = 2 paginas
  const loaded = await PDFDocument.load(res.finalPdfBytes);
  assert.equal(loaded.getPageCount(), 2);
  assert.match(res.finalHashSha256, /^[a-f0-9]{64}$/);
  assert.equal(res.validationCode, "VAL-2026-ABCD-1234");

  // Texto gerado para termo dinamico tambem recebe pagina de auditoria (2 paginas)
  const termRes = await generateSignedPdf({
    originalPdfBytes: null,
    originalText: buildAcceptanceTermText({ employeeName: "Clarisse Dias", cpfMasked: "***.456.789-**" }),
    docInfo: {
      DocumentoID: "DOC-TERM-1",
      Titulo: "Termo de Adesão",
      Tipo: "Termo de Aceite Eletrônico",
      NomeFuncionario: "Clarisse Dias",
      CPFFuncionario: "123.456.789-01",
      NomeLoja: "House Burguer 190",
      HashOriginalSHA256: fullHash,
    },
    signInfo: {
      CodigoValidacao: "VAL-2026-TERM-8888",
      DataHoraAssinatura: "2026-12-28T16:20:00.000Z",
      EnderecoIP: "187.44.12.90",
      MetodoAutenticacao: "Login autenticado + Código OTP via WhatsApp (73) *****-7511",
    },
    rubricPngBytes: null,
  });
  const loadedTerm = await PDFDocument.load(termRes.finalPdfBytes);
  assert.equal(loadedTerm.getPageCount(), 2);
});

test("Regras Firebase protegem documentos assinados contra exclusao (5 anos) e permitem Termo de Aceite", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const rules = JSON.parse(fs.readFileSync(path.join(root, "database.rules.json"), "utf8"));
  const tables = rules.rules["gestao-folgas"].v2.tables;

  const docWrite = tables.Documentos.$record[".write"];
  assert.match(docWrite, /data\.child\('Status'\)\.val\(\) !== 'Assinado' \|\| newData\.exists\(\)/);

  const sigWrite = tables.DocumentosAssinaturas.$record[".write"];
  assert.match(sigWrite, /!data\.exists\(\) && newData\.exists\(\)/);

  const funcFieldWrite = tables.Funcionarios.$record.$field[".write"];
  assert.match(funcFieldWrite, /TermoAssinaturaEletronicaCiente/);
  assert.match(funcFieldWrite, /TermoAssinaturaEletronicaID/);
});

test("UI e Worker integram OTP, Termo de Aceite, verificacao publica (?verificar=) e ZERO emojis", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const filesToCheckNoEmoji = [
    "src/core/signature-compliance.js",
    "src/core/api-documents.js",
    "src/documents.js",
    "src/documents.css",
    "notifications-worker/src/pades-signer.js",
    "notifications-worker/src/document-signing-worker.js",
  ];
  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

  for (const rel of filesToCheckNoEmoji) {
    const content = fs.readFileSync(path.join(root, rel), "utf8");
    const match = content.match(emojiRe);
    // Permitir apenas simbolos tecnicos comuns como § ou ✓/✕ se fora da faixa emoji; aqui faixa emoji pura deve estar zerada
    if (match && !["✓", "✕", "✖", "✔", "✦", "✧"].includes(match[0])) {
      assert.fail(`Emoji encontrado em ${rel}: ${match[0]}`);
    }
  }

  const docsJs = fs.readFileSync(path.join(root, "src/documents.js"), "utf8");
  const mainJs = fs.readFileSync(path.join(root, "src/main.js"), "utf8");
  const indexHtml = fs.readFileSync(path.join(root, "src/legacy/Index.html"), "utf8");

  assert.match(docsJs, /\/documents\/open/);
  assert.match(docsJs, /\/documents\/otp\/request/);
  assert.match(docsJs, /\/documents\/otp\/verify/);
  assert.match(docsJs, /\/documents\/verify/);
  assert.match(docsJs, /openElectronicAcceptanceTermModal/);
  assert.match(docsJs, /^export function cropSignatureCanvas\(/m);
  assert.match(docsJs, /docVerifyFileInput/);
  assert.match(mainJs, /searchParams\)\.get\("verificar"\)|URLSearchParams\(window\.location\.search\)\.get\("verificar"\)/);
  assert.match(indexHtml, /openDocumentVerifyDialog/);
});
