import qrcodeFactory from "qrcode-generator";
import { rgb } from "pdf-lib";

export const PUBLIC_VERIFY_BASE_URL =
  "https://houseburgertx-beep.github.io/Gestao-de-folgas3.0/";
export const ELECTRONIC_SIGNATURE_TERM_DOC_ID =
  "TERMO_ACEITE_ASSINATURA_ELETRONICA";
export const ELECTRONIC_SIGNATURE_TERM_VERSION = "1.0";
export const LEGAL_RETENTION_YEARS = 5;

/**
 * Mascara o CPF no padrão LGPD / parecer jurídico: ***.456.789-**
 */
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

/**
 * Gera o link público oficial de verificação de autenticidade pelo código ou hash.
 */
export function buildPublicVerificationUrl(validationCode) {
  const code = String(validationCode || "").trim();
  if (!code) return PUBLIC_VERIFY_BASE_URL;
  return `${PUBLIC_VERIFY_BASE_URL}?verificar=${encodeURIComponent(code)}`;
}

/**
 * Calcula a data mínima de guarda legal (padrão: +5 anos, conforme CLT/FGTS/MP 2.200-2).
 */
export function computeRetentionUntilIso(signedAtIso, years = LEGAL_RETENTION_YEARS) {
  const base = signedAtIso ? new Date(signedAtIso) : new Date();
  const target = new Date(Number.isFinite(base.getTime()) ? base.getTime() : Date.now());
  target.setUTCFullYear(target.getUTCFullYear() + Number(years || LEGAL_RETENTION_YEARS));
  return target.toISOString();
}

/**
 * Gera a matriz booleana de um QR Code ISO/IEC 18004 (nível de correção M).
 */
export function buildQrMatrix(text) {
  const content = String(text || "").trim();
  if (!content) return null;
  const qr = qrcodeFactory(0, "M");
  qr.addData(content);
  qr.make();
  const count = qr.getModuleCount();
  return {
    size: count,
    isDark: (row, col) => qr.isDark(row, col),
  };
}

/**
 * Desenha um QR Code vetorial nítido diretamente em uma página pdf-lib.
 */
export function drawQrCodeOnPdfPage(page, text, { x, y, size = 64, quietZoneModules = 2 } = {}) {
  const matrix = buildQrMatrix(text);
  if (!matrix || !matrix.size) return false;

  const totalModules = matrix.size + quietZoneModules * 2;
  const moduleSize = size / totalModules;

  // Fundo branco de alto contraste (quiet zone obrigatória para leitura rápida)
  page.drawRectangle({
    x,
    y,
    width: size,
    height: size,
    color: rgb(1, 1, 1),
    borderColor: rgb(0.78, 0.83, 0.9),
    borderWidth: 0.5,
  });

  const dark = rgb(0.06, 0.09, 0.16);
  for (let row = 0; row < matrix.size; row++) {
    for (let col = 0; col < matrix.size; col++) {
      if (!matrix.isDark(row, col)) continue;
      const drawX = x + (col + quietZoneModules) * moduleSize;
      // PDF tem origem no canto inferior esquerdo; inverte o eixo Y da matriz
      const drawY = y + size - (row + quietZoneModules + 1) * moduleSize;
      page.drawRectangle({
        x: drawX,
        y: drawY,
        width: moduleSize + 0.08,
        height: moduleSize + 0.08,
        color: dark,
      });
    }
  }
  return true;
}

/**
 * Gera SVG vetorial de QR Code para exibição na tela do app / portal público.
 */
export function buildQrSvg(text, size = 148) {
  const matrix = buildQrMatrix(text);
  if (!matrix || !matrix.size) return "";
  const quiet = 2;
  const total = matrix.size + quiet * 2;
  const rects = [];
  for (let r = 0; r < matrix.size; r++) {
    for (let c = 0; c < matrix.size; c++) {
      if (matrix.isDark(r, c)) {
        rects.push(`<rect x="${c + quiet}" y="${r + quiet}" width="1" height="1"/>`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" role="img" aria-label="QR Code de verificação"><rect width="${total}" height="${total}" fill="#ffffff"/><g fill="#0f172a">${rects.join("")}</g></svg>`;
}

/**
 * Texto oficial do Termo de Adesão e Aceite para Assinatura Eletrônica
 * (MP nº 2.200-2/2001, art. 10, §2º · Lei nº 14.063/2020 · CLT art. 464 · LGPD).
 */
export function buildAcceptanceTermText({
  employeeName = "Colaborador(a)",
  cpfMasked = "CPF não informado",
  storeName = "Grupo House 190",
  dateBR = "",
} = {}) {
  const formattedDate =
    dateBR ||
    new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Bahia",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    }).format(new Date());

  return `TERMO DE ADESÃO E ACEITE PARA ASSINATURA ELETRÔNICA DE DOCUMENTOS TRABALHISTAS
Versão ${ELECTRONIC_SIGNATURE_TERM_VERSION} — Base Legal: MP nº 2.200-2/2001 (art. 10, §2º), Lei nº 14.063/2020, CLT (art. 464) e LGPD (Lei nº 13.709/2018)

EMPREGADOR: ${storeName} (Grupo House 190)
COLABORADOR(A): ${employeeName}
CPF (parcial): ${cpfMasked}
DATA DE FORMALIZAÇÃO: ${formattedDate}

1. OBJETO E CONCORDÂNCIA EXPRESSA
Pelo presente termo, o(a) COLABORADOR(A) e o EMPREGADOR concordam expressamente em utilizar e reconhecer como válida, íntegra e plenamente eficaz a assinatura eletrônica realizada por meio da plataforma oficial Gestão de Folgas 3.0 / Grupo House 190 para recibos de pagamento (holerites), espelhos de ponto mensais, recibos de vale/adiantamento, termos, acordos individuais, comunicados e demais documentos da relação de trabalho, nos termos do art. 10, §2º, da Medida Provisória nº 2.200-2/2001 e da Lei nº 14.063/2020.

2. AUTENTICAÇÃO E VERIFICAÇÃO DE IDENTIDADE
O(A) COLABORADOR(A) declara ciência de que cada assinatura eletrônica será vinculada à sua conta individual autenticada e confirmada mediante código numérico de uso único (OTP) enviado ao WhatsApp ou e-mail previamente cadastrado junto ao Recursos Humanos, ficando registrados a data, a hora oficial (Brasília e UTC), o endereço IP, o dispositivo utilizado e o canal de validação.

3. INTEGRIDADE, SELO DIGITAL E TRILHA DE AUDITORIA
Cada documento assinado eletronicamente receberá resumo criptográfico integral (Hash SHA-256), página de Trilha de Auditoria com histórico completo dos eventos, link e QR Code para verificação pública de autenticidade, bem como selagem digital institucional no padrão PAdES (certificado e-CNPJ A1 do empregador, quando ativo), permitindo detectar qualquer modificação posterior.

4. GUARDA, ACESSO E RESPONSABILIDADE
O EMPREGADOR compromete-se a armazenar os documentos assinados e respectivas trilhas de auditoria pelo prazo mínimo de 5 (cinco) anos, assegurando ao(à) COLABORADOR(A) o acesso e o download das vias assinadas a qualquer tempo. O(A) COLABORADOR(A) compromete-se a manter suas credenciais de acesso em sigilo, não compartilhar códigos OTP com terceiros e informar imediatamente ao RH qualquer alteração de telefone, e-mail ou suspeita de uso indevido.

5. VIGÊNCIA E DIREITO À VIA FÍSICA
Este termo possui validade por prazo indeterminado enquanto perdurar o vínculo empregatício, sem prejuízo do valor probatório do comprovante bancário de depósito salarial previsto no art. 464, parágrafo único, da CLT, nem da faculdade de solicitação de via física quando necessário.

Ao confirmar este aceite mediante código de verificação e rubrica eletrônica, o(a) COLABORADOR(A) declara ter lido integralmente e concordado com todas as cláusulas acima.`;
}

/**
 * Rótulos legíveis dos eventos da Trilha de Auditoria.
 */
export const AUDIT_EVENT_LABELS = Object.freeze({
  DOC_CREATED: "Envio / Disponibilização do Documento",
  DOC_OPENED: "Abertura e Visualização pelo Colaborador",
  OTP_SENT: "Envio de Código de Autenticação (OTP)",
  OTP_VERIFIED: "Validação do Código de Autenticação (OTP)",
  TERMS_ACCEPTED: "Aceite do Termo de Assinatura Eletrônica",
  DOC_SIGNED: "Aceite e Assinatura Eletrônica Confirmada",
  PADES_SEALED: "Selagem Criptográfica PAdES (e-CNPJ A1)",
});
