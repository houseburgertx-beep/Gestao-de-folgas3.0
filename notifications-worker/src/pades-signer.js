import forge from "node-forge";
import { PDFDocument } from "pdf-lib";
import { pdflibAddPlaceholder } from "@signpdf/placeholder-pdf-lib";
import signpdfModule from "@signpdf/signpdf";
import { resolveIcpBrasilChainPems } from "./icp-brasil-chains.js";

const signpdf = signpdfModule?.default || signpdfModule;
const Signer = signpdfModule?.Signer;

const OID_PKCS7_DATA = "1.2.840.113549.1.7.1";
const OID_PKCS7_SIGNED_DATA = "1.2.840.113549.1.7.2";
const OID_SHA256 = "2.16.840.1.101.3.4.2.1";
const OID_RSA_ENCRYPTION = "1.2.840.113549.1.1.1";
const OID_CONTENT_TYPE = "1.2.840.113549.1.9.3";
const OID_MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const OID_SIGNING_TIME = "1.2.840.113549.1.9.5";
const OID_SIGNING_CERTIFICATE_V2 = "1.2.840.113549.1.9.16.2.47";
const SUBFILTER_ETSI_CADES_DETACHED = "ETSI.CAdES.detached";

/**
 * Mapeamento de segredos dedicados por unidade (cada secret respeita o limite
 * de 5 KB do Cloudflare Workers e permite renovacao independente por CNPJ).
 */
export const STORE_CERT_BINDINGS = [
  {
    storeId: "76da39d6-155a-4308-b70b-6510a951ec58",
    label: "Tios Rockets Pizzaria LTDA / House Food Park",
    b64Key: "ECNPJ_CERT_FOODPARK_B64",
    b64Key2: "ECNPJ_CERT_FOODPARK_B64_2",
    passKey: "ECNPJ_CERT_FOODPARK_PASS",
    aliases: ["tios rockets", "food park", "foodpark"],
  },
  {
    storeId: "7b8ea21a-d017-4a0f-a517-f54dd16c9087",
    label: "House Burguer 190 Hamburgueria LTDA (Teixeira)",
    b64Key: "ECNPJ_CERT_TEIXEIRA_B64",
    b64Key2: "ECNPJ_CERT_TEIXEIRA_B64_2",
    passKey: "ECNPJ_CERT_TEIXEIRA_PASS",
    aliases: ["house burguer 190", "house 190", "teixeira"],
  },
  {
    storeId: "97595134-05f0-4b1f-b99f-a97c544b2866",
    label: "A.M. Gourmet Lanchonete LTDA (Eunapolis)",
    b64Key: "ECNPJ_CERT_EUNAPOLIS_B64",
    b64Key2: "ECNPJ_CERT_EUNAPOLIS_B64_2",
    passKey: "ECNPJ_CERT_EUNAPOLIS_PASS",
    aliases: ["a.m. gourmet", "a m gourmet", "gourmet", "eunapolis", "eunápolis"],
  },
];

function base64ToBuffer(b64) {
  const clean = String(b64 || "").replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  return Buffer.from(clean, "base64");
}

function sha256Binary(binaryStr) {
  const md = forge.md.sha256.create();
  md.update(binaryStr);
  return md.digest();
}

function bufferToSha256Hex(buf) {
  return sha256Binary(Buffer.from(buf).toString("binary")).toHex();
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

function parseP12Bundle(pfxBytes, passphrase) {
  const der = Buffer.from(pfxBytes).toString("binary");
  const p12Asn1 = forge.asn1.fromDer(der);
  const p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, false, String(passphrase || ""));

  const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
  const shroudedKeyBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || [];
  const plainKeyBags = p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] || [];
  const keyBags = shroudedKeyBags.length ? shroudedKeyBags : plainKeyBags;

  if (!certBags.length || !keyBags.length || !keyBags[0]?.key) {
    throw new Error("Certificado PFX/P12 invalido: chave privada ou certificado publico ausentes.");
  }

  const privateKey = keyBags[0].key;
  const certs = certBags.map((b) => b.cert).filter(Boolean);

  // Seleciona o certificado folha correspondente a chave privada (match exato de modulo RSA)
  let leafCert = certs.find((c) => {
    try {
      return (
        c?.publicKey?.n &&
        privateKey?.n &&
        privateKey.n.compareTo(c.publicKey.n) === 0 &&
        privateKey.e.compareTo(c.publicKey.e) === 0
      );
    } catch {
      return false;
    }
  });

  if (!leafCert) {
    leafCert = certs.find((c) => {
      const bc = c.getExtension("basicConstraints");
      return !bc || !bc.cA;
    }) || certs[0];
  }

  return { privateKey, leafCert, certs };
}

function buildSigningTimeAsn1(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const jan1950 = Date.UTC(1950, 0, 1, 0, 0, 0);
  const jan2050 = Date.UTC(2050, 0, 1, 0, 0, 0);
  if (d.getTime() >= jan1950 && d.getTime() < jan2050) {
    return forge.asn1.create(
      forge.asn1.Class.UNIVERSAL,
      forge.asn1.Type.UTCTIME,
      false,
      forge.asn1.dateToUtcTime(d),
    );
  }
  return forge.asn1.create(
    forge.asn1.Class.UNIVERSAL,
    forge.asn1.Type.GENERALIZEDTIME,
    false,
    forge.asn1.dateToGeneralizedTime(d),
  );
}

function buildAttributeAsn1(oid, valueAsn1) {
  const asn1 = forge.asn1;
  return asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
    asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer(oid).getBytes()),
    asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SET, true, [valueAsn1]),
  ]);
}

function extractTbsIssuerAndSerial(certAsn1) {
  const tbs = certAsn1.value[0];
  const hasExplicitVersion =
    tbs.value[0]?.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC &&
    tbs.value[0]?.type === 0;
  const serialNumberAsn1 = tbs.value[hasExplicitVersion ? 1 : 0];
  const issuerNameAsn1 = tbs.value[hasExplicitVersion ? 3 : 2];
  return { issuerNameAsn1, serialNumberAsn1 };
}

/**
 * Signer PAdES Baseline-B (ETSI EN 319 142-1 / RFC 5652 / RFC 5035):
 * - Digest SHA-256 + RSA PKCS#1 v1.5
 * - Atributo assinado obrigatorio id-aa-signingCertificateV2 (OID 1.2.840.113549.1.9.16.2.47)
 * - Ordenacao DER estrita do SET OF SignedAttributes (X.690 / RFC 5652 sec 5.4)
 * - Cadeia completa de certificados ICP-Brasil embutida no CMS SignedData
 */
class PAdESBaselineBSigner extends Signer {
  constructor(pfxBytes, { passphrase = "", extraCaPems = [] } = {}) {
    super();
    this.pfxBytes = Buffer.from(pfxBytes);
    this.passphrase = String(passphrase || "");
    this.extraCaPems = Array.isArray(extraCaPems) ? extraCaPems : [];
  }

  async sign(pdfBuffer, signingTime = undefined) {
    const asn1 = forge.asn1;
    const { privateKey, leafCert, certs } = parseP12Bundle(this.pfxBytes, this.passphrase);
    const leafCertAsn1 = forge.pki.certificateToAsn1(leafCert);
    const leafCertDer = asn1.toDer(leafCertAsn1).getBytes();
    const leafCertSha256 = sha256Binary(leafCertDer).getBytes();
    const { issuerNameAsn1, serialNumberAsn1 } = extractTbsIssuerAndSerial(leafCertAsn1);

    // Monta cadeia completa deduplicada por SHA-256 (folha + intermediarias + raiz ICP-Brasil)
    const issuerCn = String(leafCert.issuer.getField("CN")?.value || "");
    const autoChainPems = resolveIcpBrasilChainPems(issuerCn);
    const allChainCertsAsn1 = [leafCertAsn1];
    const seenHashes = new Set([sha256Binary(leafCertDer).toHex()]);

    const pushCertAsn1 = (certAsn1Obj) => {
      const derBytes = asn1.toDer(certAsn1Obj).getBytes();
      const hex = sha256Binary(derBytes).toHex();
      if (!seenHashes.has(hex)) {
        seenHashes.add(hex);
        allChainCertsAsn1.push(certAsn1Obj);
      }
    };

    for (const c of certs) {
      pushCertAsn1(forge.pki.certificateToAsn1(c));
    }
    for (const pem of [...this.extraCaPems, ...autoChainPems]) {
      if (!pem) continue;
      const decoded = forge.pem.decode(String(pem));
      for (const msg of decoded) {
        if (msg?.body) {
          pushCertAsn1(asn1.fromDer(msg.body));
        }
      }
    }

    // 1. Digest SHA-256 do conteudo PDF coberto pelo ByteRange
    const contentDigestBytes = sha256Binary(Buffer.from(pdfBuffer).toString("binary")).getBytes();

    // 2. RFC 5035 SigningCertificateV2 (hashAlgorithm omitido em DER por ser default SHA-256)
    const essCertIdV2 = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OCTETSTRING, false, leafCertSha256),
      // IssuerSerial
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
        // GeneralNames -> directoryName [4] EXPLICIT Name
        asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
          asn1.create(asn1.Class.CONTEXT_SPECIFIC, 4, true, [issuerNameAsn1]),
        ]),
        serialNumberAsn1,
      ]),
    ]);
    const signingCertV2Value = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [essCertIdV2]),
    ]);

    const rawAttrs = [
      buildAttributeAsn1(
        OID_CONTENT_TYPE,
        asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer(OID_PKCS7_DATA).getBytes()),
      ),
      buildAttributeAsn1(OID_SIGNING_TIME, buildSigningTimeAsn1(signingTime || new Date())),
      buildAttributeAsn1(
        OID_MESSAGE_DIGEST,
        asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OCTETSTRING, false, contentDigestBytes),
      ),
      buildAttributeAsn1(OID_SIGNING_CERTIFICATE_V2, signingCertV2Value),
    ];

    // Ordenacao DER canonica do SET OF Attribute (X.690 sec 11.6 / RFC 5652 sec 5.4)
    const sortedAttrs = rawAttrs
      .map((node) => ({ node, der: Buffer.from(asn1.toDer(node).getBytes(), "binary") }))
      .sort((a, b) => Buffer.compare(a.der, b.der))
      .map((entry) => entry.node);

    // Assina o SET (tag 0x31) de signedAttrs com SHA-256 + RSA PKCS#1 v1.5
    const attrsSetForDigest = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SET, true, sortedAttrs);
    const attrsMd = forge.md.sha256.create();
    attrsMd.update(asn1.toDer(attrsSetForDigest).getBytes());
    const signatureBytes = privateKey.sign(attrsMd, "RSASSA-PKCS1-V1_5");

    const sha256AlgId = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer(OID_SHA256).getBytes()),
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.NULL, false, ""),
    ]);

    const rsaAlgId = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer(OID_RSA_ENCRYPTION).getBytes()),
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.NULL, false, ""),
    ]);

    const signerInfo = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
      // version = 1
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.INTEGER, false, asn1.integerToDer(1).getBytes()),
      // sid = IssuerAndSerialNumber
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [issuerNameAsn1, serialNumberAsn1]),
      // digestAlgorithm = sha256
      sha256AlgId,
      // signedAttrs [0] IMPLICIT
      asn1.create(asn1.Class.CONTEXT_SPECIFIC, 0, true, sortedAttrs),
      // signatureAlgorithm = rsaEncryption
      rsaAlgId,
      // signature = OCTET STRING
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OCTETSTRING, false, signatureBytes),
    ]);

    const signedData = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
      // version = 1
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.INTEGER, false, asn1.integerToDer(1).getBytes()),
      // digestAlgorithms SET OF AlgorithmIdentifier
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SET, true, [sha256AlgId]),
      // encapContentInfo (detached pkcs7-data)
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
        asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer(OID_PKCS7_DATA).getBytes()),
      ]),
      // certificates [0] IMPLICIT
      asn1.create(asn1.Class.CONTEXT_SPECIFIC, 0, true, allChainCertsAsn1),
      // signerInfos SET OF SignerInfo
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SET, true, [signerInfo]),
    ]);

    const contentInfo = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer(OID_PKCS7_SIGNED_DATA).getBytes()),
      asn1.create(asn1.Class.CONTEXT_SPECIFIC, 0, true, [signedData]),
    ]);

    return Buffer.from(asn1.toDer(contentInfo).getBytes(), "binary");
  }
}

/**
 * Le metadados publicos do certificado A1 (.pfx/.p12) sem expor a chave privada.
 */
export function inspectPfxMetadata(pfxBytes, passphrase) {
  const { leafCert, certs } = parseP12Bundle(pfxBytes, passphrase);

  const cn = String(leafCert.subject.getField("CN")?.value || "");
  const org = String(leafCert.subject.getField("O")?.value || "");
  const issuerCn = String(leafCert.issuer.getField("CN")?.value || leafCert.issuer.getField("O")?.value || "");
  const validFrom = leafCert.validity.notBefore.toISOString();
  const validUntil = leafCert.validity.notAfter.toISOString();
  const now = Date.now();
  const daysRemaining = Math.floor((leafCert.validity.notAfter.getTime() - now) / 86400000);
  const expired = leafCert.validity.notAfter.getTime() < now;
  const notYetValid = leafCert.validity.notBefore.getTime() > now;
  const autoChain = resolveIcpBrasilChainPems(issuerCn);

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
    chainLength: certs.length,
    effectiveChainLength: certs.length > 1 ? certs.length : 1 + autoChain.length,
  };
}

function readDedicatedStoreBinding(env, binding) {
  const b64 = String(env?.[binding.b64Key] || "") + String(env?.[binding.b64Key2] || "");
  if (!b64.trim() || env?.[binding.passKey] === undefined) return null;
  return {
    source: `store_secret:${binding.storeId}`,
    pfxBytes: base64ToBuffer(b64),
    passphrase: String(env[binding.passKey] || ""),
  };
}

/**
 * Resolve o certificado e-CNPJ A1 configurado para a unidade (LojaID) ou padrao do grupo.
 * Suporta:
 * 1) env.ECNPJ_CERTS_JSON = '{"<LojaID>": {"pfxBase64": "...", "passphrase": "..."}}'
 * 2) Segredos dedicados por unidade (ECNPJ_CERT_FOODPARK_B64/_PASS, ECNPJ_CERT_TEIXEIRA_B64/_PASS, ECNPJ_CERT_EUNAPOLIS_B64/_PASS)
 * 3) env.ECNPJ_PFX_B64 + env.ECNPJ_PFX_PASS (padrao unico opcional)
 * Garante isolamento estrito por CNPJ: uma unidade conhecida sem certificado NUNCA usa o CNPJ de outra unidade.
 */
export function resolveStoreCertificate(env, storeId = "", storeName = "") {
  const normStoreId = String(storeId || "").trim();
  const normStoreName = String(storeName || "").trim().toLowerCase();

  let parsedJsonMap = null;
  if (env?.ECNPJ_CERTS_JSON) {
    try {
      const parsed = typeof env.ECNPJ_CERTS_JSON === "string"
        ? JSON.parse(env.ECNPJ_CERTS_JSON)
        : env.ECNPJ_CERTS_JSON;
      if (parsed && typeof parsed === "object") {
        parsedJsonMap = parsed;
      }
    } catch (err) {
      console.warn("[pades] ECNPJ_CERTS_JSON malformado:", err?.message || err);
    }
  }

  // 1. Match exato por LojaID em ECNPJ_CERTS_JSON
  if (parsedJsonMap && normStoreId) {
    const direct = parsedJsonMap[normStoreId];
    if (direct?.pfxBase64 && direct?.passphrase !== undefined) {
      return {
        source: `store:${normStoreId}`,
        pfxBytes: base64ToBuffer(direct.pfxBase64),
        passphrase: String(direct.passphrase || ""),
      };
    }
  }

  // 2. Match exato por LojaID em segredos dedicados por unidade
  if (normStoreId) {
    const dedicated = STORE_CERT_BINDINGS.find((b) => b.storeId === normStoreId);
    if (dedicated) {
      const resolved = readDedicatedStoreBinding(env, dedicated);
      if (resolved) return resolved;
      // Loja conhecida sem certificado proprio: nao faz cross-signing com outro CNPJ
      return null;
    }
  }

  // 3. Match por nome parcial em ECNPJ_CERTS_JSON (quando LojaID nao foi informado)
  if (parsedJsonMap && normStoreName) {
    for (const [k, v] of Object.entries(parsedJsonMap)) {
      if (k === "default" || !v?.pfxBase64) continue;
      if (normStoreName.includes(k.toLowerCase())) {
        return {
          source: `store_name:${k}`,
          pfxBytes: base64ToBuffer(v.pfxBase64),
          passphrase: String(v.passphrase || ""),
        };
      }
    }
  }

  // 4. Match por alias da unidade em segredos dedicados (apenas se LojaID vazio ou desconhecido)
  if (normStoreName) {
    for (const binding of STORE_CERT_BINDINGS) {
      if (binding.aliases.some((alias) => normStoreName.includes(alias))) {
        const resolved = readDedicatedStoreBinding(env, binding);
        if (resolved) return resolved;
      }
    }
  }

  // 5. Fallback explicito "default" (apenas se configurado pelo operador)
  if (parsedJsonMap?.default?.pfxBase64 && parsedJsonMap.default.passphrase !== undefined) {
    return {
      source: "default_map",
      pfxBytes: base64ToBuffer(parsedJsonMap.default.pfxBase64),
      passphrase: String(parsedJsonMap.default.passphrase || ""),
    };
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
 * Aplica selo criptografico PAdES-B-B (ETSI.CAdES.detached + signingCertificateV2 + cadeia ICP-Brasil)
 * ao PDF final usando o certificado e-CNPJ A1 (.pfx/.p12) da empresa.
 */
export async function signPdfPAdES({
  pdfBytes,
  pfxBytes,
  passphrase,
  extraCaPems = [],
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
    throw new Error(`Certificado e-CNPJ A1 ainda nao esta vigente (inicio em ${meta.validFrom.slice(0, 10)}).`);
  }

  const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: false });
  pdflibAddPlaceholder({
    pdfDoc,
    reason: String(reason).slice(0, 180),
    contactInfo: String(contactInfo).slice(0, 120),
    name: String(meta.subject || signerName).slice(0, 120),
    location: String(location).slice(0, 80),
    subFilter: SUBFILTER_ETSI_CADES_DETACHED,
    signatureLength: 32768, // 16.384 bytes DER: comporta cadeia ICP-Brasil completa + atributos CAdES
  });

  const pdfWithPlaceholder = Buffer.from(
    await pdfDoc.save({ useObjectStreams: false }),
  );
  const signer = new PAdESBaselineBSigner(Buffer.from(pfxBytes), {
    passphrase: String(passphrase || ""),
    extraCaPems,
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

function extractExactDerFromPaddedHex(hexString) {
  const raw = Buffer.from(hexString, "hex");
  if (raw.length < 2 || raw[0] !== 0x30) {
    throw new Error("Assinatura CMS nao inicia com SEQUENCE DER valida.");
  }
  let derLen;
  if (raw[1] & 0x80) {
    const numLenBytes = raw[1] & 0x7f;
    let bodyLen = 0;
    for (let i = 0; i < numLenBytes; i++) {
      bodyLen = (bodyLen << 8) | raw[2 + i];
    }
    derLen = 2 + numLenBytes + bodyLen;
  } else {
    derLen = 2 + raw[1];
  }
  if (derLen > raw.length) {
    throw new Error("Comprimento DER da assinatura CMS excede o placeholder.");
  }
  return raw.subarray(0, derLen);
}

/**
 * Verifica estruturalmente um PDF assinado em PAdES (ByteRange, SubFilter, CMS DER,
 * cadeia de certificados e atributo RFC 5035 signingCertificateV2).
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

  const subFilterMatch = latin.match(/\/SubFilter\s*\/(ETSI\.CAdES\.detached|adbe\.pkcs7\.detached)/);
  if (!subFilterMatch) {
    return { valid: false, reason: "SubFilter PKCS#7/CAdES ausente." };
  }
  const subFilter = subFilterMatch[1];

  const contentsSlice = latin.slice(b0 + l0, b1);
  const hexMatch = contentsSlice.match(/<([0-9a-fA-F]+)>/);
  if (!hexMatch) {
    return { valid: false, reason: "Conteudo hexadecimal da assinatura ausente." };
  }

  const derBuf = extractExactDerFromPaddedHex(hexMatch[1]);
  const sigDerBinary = derBuf.toString("binary");
  const asn1 = forge.asn1.fromDer(sigDerBinary);
  const p7 = forge.pkcs7.messageFromAsn1(asn1);

  const certs = p7.certificates || [];
  const leaf = certs.find((c) => {
    const bc = c.getExtension("basicConstraints");
    return !bc || !bc.cA;
  }) || certs[0];
  const subject = leaf ? String(leaf.subject.getField("CN")?.value || "") : "";

  // Verifica presenca do OID id-aa-signingCertificateV2 (1.2.840.113549.1.9.16.2.47) nos bytes DER
  const signingCertV2OidDer = Buffer.from(
    forge.asn1.oidToDer(OID_SIGNING_CERTIFICATE_V2).getBytes(),
    "binary",
  );
  const hasSigningCertificateV2 = derBuf.includes(signingCertV2OidDer);

  return {
    valid: true,
    subFilter,
    hasSigningCertificateV2,
    signatureDerBytes: derBuf.length,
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
  const seenScopes = new Set();

  if (env?.ECNPJ_CERTS_JSON) {
    try {
      const parsed = typeof env.ECNPJ_CERTS_JSON === "string"
        ? JSON.parse(env.ECNPJ_CERTS_JSON)
        : env.ECNPJ_CERTS_JSON;
      for (const [key, entry] of Object.entries(parsed || {})) {
        if (!entry?.pfxBase64) continue;
        seenScopes.add(key);
        try {
          const meta = inspectPfxMetadata(base64ToBuffer(entry.pfxBase64), entry.passphrase);
          items.push({ scope: key, configured: true, ...meta });
        } catch (err) {
          items.push({ scope: key, configured: true, error: String(err?.message || err) });
        }
      }
    } catch {
      items.push({ scope: "ECNPJ_CERTS_JSON", configured: true, error: "JSON invalido" });
    }
  }

  for (const binding of STORE_CERT_BINDINGS) {
    if (seenScopes.has(binding.storeId)) continue;
    const resolved = readDedicatedStoreBinding(env, binding);
    if (!resolved) continue;
    seenScopes.add(binding.storeId);
    try {
      const meta = inspectPfxMetadata(resolved.pfxBytes, resolved.passphrase);
      items.push({
        scope: binding.storeId,
        unitLabel: binding.label,
        configured: true,
        ...meta,
      });
    } catch (err) {
      items.push({
        scope: binding.storeId,
        unitLabel: binding.label,
        configured: true,
        error: String(err?.message || err),
      });
    }
  }

  if (env?.ECNPJ_PFX_B64 && !seenScopes.has("default")) {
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
