import forge from "node-forge";
import { PDFDocument } from "pdf-lib";
import { pdflibAddPlaceholder } from "@signpdf/placeholder-pdf-lib";
import signpdfModule from "@signpdf/signpdf";
import { P12Signer } from "@signpdf/signer-p12";

const signpdf = signpdfModule?.default || signpdfModule;

function base64ToBuffer(b64) {
  const clean = String(b64 || "").replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  return Buffer.from(clean, "base64");
}

function bufferToSha256Hex(buf) {
  const md = forge.md.sha256.create();
  md.update(Buffer.from(buf).toString("binary"));
  return md.digest().toHex();
}

function extractCnpjFromCert(cert) {
  const cnAttr = cert.subject.getField("CN");
  const cnVal = String(cnAttr?.value || "");
  const cnMatch = cnVal.match(/(\d{14})/);
  if (cnMatch) return formatCnpj(cnMatch[1]);

  // ICP-Brasil PJ CNPJ OID 2.16.76.1.3.3 inside Subject Alternative Name
  const sanExt = cert.getExtension("subjectAltName");
  if (sanExt && Array.isArray(sanExt.altNames)) {
    for (const alt of sanExt.altNames) {
      const raw = String(alt?.value || "");
      const m = raw.match(/(\d{14})/);
      if (m) return formatCnpj(m[1]);
    }
  }
  return "";
}

export function formatCnpj(digits) {
  const d = String(digits || "").replace(/\D/g, "");
  if (d.length !== 14) return String(digits || "");
  return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12, 14)}`;
}

/**
 * Lê metadados públicos do certificado A1 (.pfx/.p12) sem expor a chave privada.
 */
export function inspectPfxMetadata(pfxBytes, passphrase) {
  const der = Buffer.from(pfxBytes).toString("binary");
  const p12Asn1 = forge.asn1.fromDer(der);
  const p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, false, String(passphrase || ""));

  const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
  const keyBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || [];

  if (!certBags.length || !keyBags.length) {
    throw new Error("Certificado PFX/P12 inválido: chave privada ou certificado público ausentes.");
  }

  // Seleciona o certificado folha (o que não é CA ou corresponde à chave)
  let leafCert = certBags[0].cert;
  for (const bag of certBags) {
    const bc = bag.cert?.getExtension("basicConstraints");
    if (!bc || !bc.cA) {
      leafCert = bag.cert;
      break;
    }
  }

  const cn = String(leafCert.subject.getField("CN")?.value || "");
  const org = String(leafCert.subject.getField("O")?.value || "");
  const issuerCn = String(leafCert.issuer.getField("CN")?.value || leafCert.issuer.getField("O")?.value || "");
  const validFrom = leafCert.validity.notBefore.toISOString();
  const validUntil = leafCert.validity.notAfter.toISOString();
  const now = Date.now();
  const daysRemaining = Math.floor((leafCert.validity.notAfter.getTime() - now) / 86400000);
  const expired = leafCert.validity.notAfter.getTime() < now;
  const notYetValid = leafCert.validity.notBefore.getTime() > now;

  return {
    subject: cn || org || "Certificado Digital e-CNPJ A1",
    organization: org,
    cnpj: extractCnpjFromCert(leafCert),
    issuer: issuerCn,
    serialNumber: String(leafCert.serialNumber || ""),
    validFrom,
    validUntil,
    daysRemaining,
    expired,
    notYetValid,
    chainLength: certBags.length,
  };
}

/**
 * Resolve o certificado e-CNPJ A1 configurado para a unidade (LojaID) ou padrão do grupo.
 * Suporta:
 * 1) env.ECNPJ_CERTS_JSON = '{"<LojaID>": {"pfxBase64": "...", "passphrase": "..."}, "default": {...}}'
 * 2) env.ECNPJ_PFX_B64 + env.ECNPJ_PFX_PASS (padrão único do grupo)
 */
export function resolveStoreCertificate(env, storeId = "", storeName = "") {
  const normStoreId = String(storeId || "").trim();
  const normStoreName = String(storeName || "").trim().toLowerCase();

  if (env?.ECNPJ_CERTS_JSON) {
    try {
      const parsed = typeof env.ECNPJ_CERTS_JSON === "string"
        ? JSON.parse(env.ECNPJ_CERTS_JSON)
        : env.ECNPJ_CERTS_JSON;
      if (parsed && typeof parsed === "object") {
        const direct = normStoreId ? parsed[normStoreId] : null;
        if (direct?.pfxBase64 && direct?.passphrase !== undefined) {
          return {
            source: `store:${normStoreId}`,
            pfxBytes: base64ToBuffer(direct.pfxBase64),
            passphrase: String(direct.passphrase || ""),
          };
        }
        // Match por nome parcial da loja, se configurado
        for (const [k, v] of Object.entries(parsed)) {
          if (k === "default" || !v?.pfxBase64) continue;
          if (normStoreName && normStoreName.includes(k.toLowerCase())) {
            return {
              source: `store_name:${k}`,
              pfxBytes: base64ToBuffer(v.pfxBase64),
              passphrase: String(v.passphrase || ""),
            };
          }
        }
        if (parsed.default?.pfxBase64 && parsed.default?.passphrase !== undefined) {
          return {
            source: "default_map",
            pfxBytes: base64ToBuffer(parsed.default.pfxBase64),
            passphrase: String(parsed.default.passphrase || ""),
          };
        }
      }
    } catch (err) {
      console.warn("[pades] ECNPJ_CERTS_JSON malformado:", err?.message || err);
    }
  }

  if (env?.ECNPJ_PFX_B64 && env?.ECNPJ_PFX_PASS !== undefined) {
    return {
      source: "default_secret",
      pfxBytes: base64ToBuffer(env.ECNPJ_PFX_B64),
      passphrase: String(env.ECNPJ_PFX_PASS || ""),
    };
  }

  return null;
}

/**
 * Aplica selo criptográfico PAdES (adbe.pkcs7.detached / PKCS#7 CMS) ao PDF final
 * usando o certificado e-CNPJ A1 (.pfx/.p12) da empresa.
 */
export async function signPdfPAdES({
  pdfBytes,
  pfxBytes,
  passphrase,
  reason = "Selagem criptografica PAdES - Grupo House 190 (MP 2.200-2/2001)",
  location = "Brasil",
  contactInfo = "rh@grupohouse190.com.br",
  signerName = "Grupo House 190",
}) {
  const meta = inspectPfxMetadata(pfxBytes, passphrase);
  if (meta.expired) {
    throw new Error(`Certificado e-CNPJ A1 expirado em ${meta.validUntil.slice(0, 10)}. Renove o certificado.`);
  }
  if (meta.notYetValid) {
    throw new Error(`Certificado e-CNPJ A1 ainda não está vigente (início em ${meta.validFrom.slice(0, 10)}).`);
  }

  const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: false });
  pdflibAddPlaceholder({
    pdfDoc,
    reason: String(reason).slice(0, 180),
    contactInfo: String(contactInfo).slice(0, 120),
    name: String(meta.subject || signerName).slice(0, 120),
    location: String(location).slice(0, 80),
    signatureLength: 16384,
  });

  const pdfWithPlaceholder = Buffer.from(
    await pdfDoc.save({ useObjectStreams: false }),
  );
  const signer = new P12Signer(Buffer.from(pfxBytes), {
    passphrase: String(passphrase || ""),
  });
  const signedBuffer = await signpdf.sign(pdfWithPlaceholder, signer);
  const signedPdfBytes = new Uint8Array(signedBuffer);
  const sha256Hex = bufferToSha256Hex(signedBuffer);

  return {
    signedPdfBytes,
    sha256Hex,
    certificate: meta,
  };
}

/**
 * Verifica estruturalmente um PDF assinado em PAdES (ByteRange, SubFilter e PKCS#7 válido).
 */
export function verifyPdfPAdESStructure(pdfBytes) {
  const buf = Buffer.from(pdfBytes);
  const latin = buf.toString("latin1");
  const byteRangeMatch = latin.match(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/);
  if (!byteRangeMatch) {
    return { valid: false, reason: "ByteRange ausente no PDF." };
  }
  const [b0, l0, b1, l1] = byteRangeMatch.slice(1).map(Number);
  if (b0 !== 0 || b1 + l1 > buf.length || b1 <= b0 + l0) {
    return { valid: false, reason: "ByteRange fora dos limites do PDF." };
  }

  const hasSubFilter = /\/SubFilter\s*\/adbe\.pkcs7\.detached/.test(latin) ||
    /\/SubFilter\s*\/ETSI\.CAdES\.detached/.test(latin);
  if (!hasSubFilter) {
    return { valid: false, reason: "SubFilter PKCS#7/CAdES ausente." };
  }

  const contentsSlice = latin.slice(b0 + l0, b1);
  const hexMatch = contentsSlice.match(/<([0-9a-fA-F]+)>/);
  if (!hexMatch) {
    return { valid: false, reason: "Conteudo hexadecimal da assinatura ausente." };
  }
  const sigHex = hexMatch[1].replace(/00+$/, "");
  const paddedHex = sigHex.length % 2 === 1 ? `${sigHex}0` : sigHex;
  const sigDer = Buffer.from(paddedHex, "hex").toString("binary");
  const asn1 = forge.asn1.fromDer(sigDer);
  const p7 = forge.pkcs7.messageFromAsn1(asn1);

  const certs = p7.certificates || [];
  const leaf = certs[0];
  const subject = leaf ? String(leaf.subject.getField("CN")?.value || "") : "";

  return {
    valid: true,
    byteRange: [b0, l0, b1, l1],
    certificateCount: certs.length,
    subject,
    coversFullDocument: b1 + l1 === buf.length,
  };
}

/**
 * Lista status (sem expor segredos) dos certificados configurados para painel administrativo.
 */
export function listConfiguredCertificatesStatus(env) {
  const items = [];
  if (env?.ECNPJ_CERTS_JSON) {
    try {
      const parsed = typeof env.ECNPJ_CERTS_JSON === "string"
        ? JSON.parse(env.ECNPJ_CERTS_JSON)
        : env.ECNPJ_CERTS_JSON;
      for (const [key, entry] of Object.entries(parsed || {})) {
        if (!entry?.pfxBase64) continue;
        try {
          const meta = inspectPfxMetadata(base64ToBuffer(entry.pfxBase64), entry.passphrase);
          items.push({ scope: key, configured: true, ...meta });
        } catch (err) {
          items.push({ scope: key, configured: true, error: String(err?.message || err) });
        }
      }
    } catch (err) {
      items.push({ scope: "ECNPJ_CERTS_JSON", configured: true, error: "JSON inválido" });
    }
  }
  if (env?.ECNPJ_PFX_B64) {
    try {
      const meta = inspectPfxMetadata(base64ToBuffer(env.ECNPJ_PFX_B64), env.ECNPJ_PFX_PASS);
      items.push({ scope: "default", configured: true, ...meta });
    } catch (err) {
      items.push({ scope: "default", configured: true, error: String(err?.message || err) });
    }
  }
  return {
    configured: items.length > 0,
    certificates: items,
  };
}
