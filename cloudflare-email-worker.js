// Cloudflare Email Worker for the mailbox that receives Oura's login codes. One file without
// dependencies: paste it into the dashboard or run `npx wrangler deploy`.
//
// - every message goes on to FALLBACK_EMAIL
// - messages with a login code also go to CODE_FORWARD_EMAIL (for autocomplete on a phone)
// - Oura's code and "your data is ready" reach Moira's server
// - a ZIP export is imported only if the subject contains EXPORT_EMAIL_TOKEN. A sender's address can
//   be forged, so without that word anyone could put invented health data into your dashboard.

export default {
  async email(message, env) {
    const mail = parseMail(await binaryString(message.raw));
    const text = normalize(`${mail.subject}\n${mail.text}`);
    const codes = extractCodes(text);
    const fromOura = /\boura(ring)?\b/.test(`${normalize(mail.from)} ${text}`);
    const ouraReady = fromOura && isReadyNotice(text);
    const ouraCode = fromOura && !ouraReady ? codes[0] : undefined;
    const exportZip = hasToken(mail.subject, env.EXPORT_EMAIL_TOKEN) ? mail.zip : undefined;

    const calls = [
      tellMoira(env, "/email-event", {
        from: mail.from,
        subject: exportZip ? "Oura export" : mail.subject, // the real subject contains the token
        ouraCode: Boolean(ouraCode),
        ouraReady,
        attachmentReceived: Boolean(exportZip),
      }),
    ];
    if (exportZip) calls.push(tellMoira(env, "/debug-export", exportZip));
    if (ouraCode) calls.push(tellMoira(env, "/otp", { code: ouraCode }));
    if (ouraReady) calls.push(tellMoira(env, "/start", {}));

    const targets = new Set([env.FALLBACK_EMAIL, codes.length ? env.CODE_FORWARD_EMAIL : ""].filter(Boolean));
    const forwards = [...targets].map((address) => message.forward(address));

    await Promise.allSettled(calls);
    const results = await Promise.allSettled(forwards);
    // Better a bounce that the sender sees than a message that silently disappears.
    if (!results.some((result) => result.status === "fulfilled")) {
      for (const { reason } of results) console.error("Forwarding failed:", reason);
      message.setReject("This mailbox cannot deliver mail at the moment.");
    }
  },
};

async function tellMoira(env, path, body) {
  try {
    const response = await fetch(`${env.MOIRA_AGENT_URL.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-moira-secret": env.MOIRA_AGENT_SECRET },
      body: JSON.stringify(body),
    });
    if (!response.ok) console.warn(`Moira answered ${response.status} to ${path}`);
  } catch (error) {
    console.error(`Moira does not answer to ${path}:`, error);
  }
}

function hasToken(subject, token) {
  return Boolean(token) && token.length >= 8 && subject.includes(token);
}

// ── What a message says ─────────────────────────────────────────────────────

function isReadyNotice(text) {
  return [
    /ready to download/,
    /data is ready/,
    /download in membership hub/,
    /donnees.*pretes/,
    /telecharge.*espace abonnement/,
    /telecharge.*membership hub/,
    /verileriniz.*hazir/,
    /indirilmeye hazir/,
    /adatai.*letolthet/,
    /letoltesre kesz/,
  ].some((pattern) => pattern.test(text));
}

/** Likely login codes, the most likely first. Expects normalized text. */
function extractCodes(text) {
  const keyword =
    "(?:code|otp|passcode|verification|verify|login|security|authentication|one-time|one time|2fa|" +
    "kod|jelszo|ellenorzo|hitelesit|guvenlik|dogrulama|tek kullan[iı]ml[iı]k|giris)";
  if (!new RegExp(keyword).test(text)) return [];
  const found = [
    ...[...text.matchAll(new RegExp(`${keyword}.{0,80}?\\b([0-9](?:[ .-]?[0-9]){3,7})\\b`, "g"))].map((m) => m[1]),
    ...[...text.matchAll(/\b[0-9]{4,8}\b/g)].map((m) => m[0]),
  ];
  const codes = found.map((value) => value.replace(/\D/g, "")).filter((value) => !/^(19|20)\d{2}$/.test(value));
  return [...new Set(codes)];
}

function normalize(text) {
  return text
    .normalize("NFD")
    .replace(/[\p{Diacritic}\u200B-\u200D\uFEFF]/gu, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

// ── MIME ────────────────────────────────────────────────────────────────────

async function binaryString(stream) {
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let result = "";
  for (let index = 0; index < bytes.length; index += 8192) {
    result += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return result;
}

function parseMail(raw) {
  const { headers } = splitEntity(raw);
  const parts = leafParts(raw);
  const inline = parts.filter((part) => !part.filename);
  const plain = inline.filter((part) => part.type === "text/plain").map(partText);
  const html = inline.filter((part) => part.type === "text/html").map((part) => htmlToText(partText(part)));
  const zip = parts.find((part) => /\.zip$/i.test(part.filename));
  return {
    from: decodeWords(headers.get("from") ?? ""),
    subject: decodeWords(headers.get("subject") ?? ""),
    text: (plain.some((text) => text.trim()) ? plain : html).join("\n"),
    zip: zip && { filename: zip.filename, contentBase64: toBase64(zip) },
  };
}

function splitEntity(source) {
  const [separator] = source.match(/\r?\n\r?\n/) ?? [""];
  const end = separator ? source.indexOf(separator) : source.length;
  const headers = new Map();
  for (const line of source.slice(0, end).replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const [, name, value] = line.match(/^([^:\s]+):\s*(.*)$/) ?? [];
    if (name && !headers.has(name.toLowerCase())) headers.set(name.toLowerCase(), value);
  }
  return { headers, body: source.slice(end + separator.length) };
}

function leafParts(source, depth = 0) {
  const { headers, body } = splitEntity(source);
  const contentType = headers.get("content-type") ?? "text/plain";
  const type = contentType.split(";", 1)[0].trim().toLowerCase();
  const boundary = parameter(contentType, "boundary");

  if (type.startsWith("multipart/") && boundary && depth < 10) {
    const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const [content] = `\n${body}`.split(new RegExp(`\\r?\\n--${escaped}--`));
    return content
      .split(new RegExp(`\\r?\\n--${escaped}[ \\t]*(?=\\r?\\n)`))
      .slice(1)
      .flatMap((part) => leafParts(part.replace(/^\r?\n/, ""), depth + 1));
  }

  const filename = parameter(headers.get("content-disposition") ?? "", "filename") || parameter(contentType, "name");
  return [
    {
      type,
      charset: parameter(contentType, "charset") || "utf-8",
      encoding: (headers.get("content-transfer-encoding") ?? "").trim().toLowerCase(),
      filename: decodeWords(filename),
      body,
    },
  ];
}

function parameter(header, name) {
  const extended = header.match(new RegExp(`;\\s*${name}\\*=[^']*'[^']*'([^;\\s]+)`, "i"));
  if (extended) {
    try {
      return decodeURIComponent(extended[1]);
    } catch {
      return extended[1];
    }
  }
  const plain = header.match(new RegExp(`;\\s*${name}=(?:"((?:[^"\\\\]|\\\\.)*)"|([^;\\s]+))`, "i"));
  return plain ? (plain[1]?.replace(/\\(.)/g, "$1") ?? plain[2]) : "";
}

function partText(part) {
  let bytes = part.body;
  if (part.encoding === "base64") bytes = fromBase64(bytes);
  if (part.encoding === "quoted-printable") bytes = fromQuotedPrintable(bytes);
  return decodeCharset(bytes, part.charset);
}

function toBase64(part) {
  return part.encoding === "base64" ? part.body.replace(/\s/g, "") : btoa(part.body);
}

function fromBase64(value) {
  try {
    return atob(value.replace(/[^A-Za-z0-9+/=]/g, ""));
  } catch {
    return "";
  }
}

function fromQuotedPrintable(value) {
  return value
    .replace(/=[ \t]*\r?\n/g, "")
    .replace(/=([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function decodeCharset(binary, charset) {
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** =?utf-8?Q?...?= in headers */
function decodeWords(value) {
  return value
    .replace(/(=\?[^?]+\?[qb]\?[^?]*\?=)\s+(?==\?)/gi, "$1")
    .replace(/=\?([^?*]+)(?:\*[^?]*)?\?([qb])\?([^?]*)\?=/gi, (_, charset, encoding, encoded) =>
      decodeCharset(
        encoding.toLowerCase() === "b" ? fromBase64(encoded) : fromQuotedPrintable(encoded.replace(/_/g, " ")),
        charset,
      ),
    );
}

function htmlToText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d{1,6});/g, (_, code) => String.fromCodePoint(Math.min(Number(code), 0x10ffff)))
    .replace(/&#x([a-f0-9]{1,5});/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&amp;/gi, "&");
}
