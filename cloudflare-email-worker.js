export default {
  async email(message, env) {
    const text = await new Response(message.raw).text();
    const codes = extractCodes(text);
    const ouraReady = isOuraReadyEmail(text);
    const ouraCode = ouraReady ? null : extractOuraCode(text, codes);
    const headers = parseHeaders(text);
    const debugExport = isDebugExportEmail(headers.subject);
    const exportAttachment = extractFirstZipAttachment(text);
    const shouldImportAttachment = exportAttachment && isOuraExportAttachmentEmail(headers, text);
    const codeForwardEmail = env.CODE_FORWARD_EMAIL || "";
    const fallbackEmail = env.FALLBACK_EMAIL || "";
    const tasks = [
      reportEmailEvent(env, {
        from: headers.from,
        subject: headers.subject,
        codes: codes.length,
        ouraCode: Boolean(ouraCode),
        ouraReady,
        attachmentReceived: Boolean(shouldImportAttachment),
      }),
    ];

    if ((debugExport && exportAttachment) || shouldImportAttachment) {
      tasks.push(sendDebugExport(env, exportAttachment));
      if (fallbackEmail) tasks.push(message.forward(fallbackEmail));
      await Promise.allSettled(tasks);
      return;
    }

    if (!codes.length) {
      if (ouraReady) tasks.push(startMoiraAgent(env));
      if (fallbackEmail) tasks.push(message.forward(fallbackEmail));
      await Promise.allSettled(tasks);
      return;
    }

    const forwardTargets = [...new Set([fallbackEmail, codeForwardEmail].filter(Boolean))];
    tasks.push(...forwardTargets.map((email) => message.forward(email)));

    if (ouraCode) {
      tasks.push(
        fetch(`${env.MOIRA_AGENT_URL}/otp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-moira-secret": env.MOIRA_AGENT_SECRET,
          },
          body: JSON.stringify({ code: ouraCode }),
        }),
      );
    }

    if (ouraReady) tasks.push(startMoiraAgent(env));

    await Promise.allSettled(tasks);
  },
};

function extractOuraCode(text, codes) {
  const ouraWindow = text.match(/oura[\s\S]{0,1200}/i);
  if (ouraWindow) {
    const [code] = extractCodes(ouraWindow[0]);
    if (code) return code;
  }
  return /oura/i.test(text) ? codes[0] : null;
}

function isOuraReadyEmail(text) {
  const normalized = normalizeText(text);

  return (
    normalized.includes("oura") &&
    [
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
    ].some((pattern) => pattern.test(normalized))
  );
}

async function startMoiraAgent(env) {
  return fetch(`${env.MOIRA_AGENT_URL}/start`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-moira-secret": env.MOIRA_AGENT_SECRET,
    },
    body: "{}",
  });
}

async function reportEmailEvent(env, event) {
  return fetch(`${env.MOIRA_AGENT_URL}/email-event`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-moira-secret": env.MOIRA_AGENT_SECRET,
    },
    body: JSON.stringify(event),
  });
}

async function sendDebugExport(env, attachment) {
  return fetch(`${env.MOIRA_AGENT_URL}/debug-export`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-moira-secret": env.MOIRA_AGENT_SECRET,
    },
    body: JSON.stringify(attachment),
  });
}

function isDebugExportEmail(subject) {
  return /moira.*debug.*export|debug.*moira.*export|moira.*export/i.test(subject);
}

function isOuraExportAttachmentEmail(headers, raw) {
  const subject = normalizeText(headers.subject);
  const from = normalizeText(headers.from);
  const filenames = attachmentFilenames(raw).map(normalizeText).join(" ");

  return (
    /ouraring|oura/.test(from) ||
    /moira|oura|export|data|adat|veri|donnee|download/.test(subject) ||
    /oura|export|data/.test(filenames)
  );
}

function attachmentFilenames(raw) {
  return [...raw.matchAll(/filename\*?=(?:"([^"]+)"|([^;\r\n]+))/gi)]
    .map((match) => decodeMimeWords(match[1] || match[2] || "").replace(/^utf-8''/i, ""))
    .filter(Boolean);
}

function extractFirstZipAttachment(raw) {
  const headerText = raw.split(/\r?\n\r?\n/, 1)[0] ?? "";
  const boundary = headerText.match(/boundary="?([^";\r\n]+)"?/i)?.[1];
  if (!boundary) return null;

  const parts = raw.split(`--${boundary}`);
  for (const part of parts) {
    if (!/content-disposition:\s*attachment/i.test(part)) continue;
    if (!/filename="?[^"\r\n]*\.zip"?/i.test(part)) continue;

    const filename = part.match(/filename="?([^"\r\n;]+)"?/i)?.[1] || `debug-export-${Date.now()}.zip`;
    const body = part.split(/\r?\n\r?\n/).slice(1).join("\n\n");
    const contentBase64 = body
      .replace(/\r?\n--$/g, "")
      .replace(/\s/g, "");

    if (contentBase64) return { filename, contentBase64 };
  }

  return null;
}

function parseHeaders(raw) {
  const headerText = raw.split(/\r?\n\r?\n/, 1)[0] ?? "";
  const unfolded = headerText.replace(/\r?\n[ \t]+/g, " ");
  return {
    from: unfolded.match(/^from:\s*(.+)$/im)?.[1] ?? "",
    subject: decodeMimeWords(unfolded.match(/^subject:\s*(.+)$/im)?.[1] ?? ""),
  };
}

function decodeMimeWords(value) {
  return value.replace(/=\?utf-8\?([qb])\?([^?]+)\?=/gi, (_, encoding, encoded) => {
    if (encoding.toLowerCase() === "b") {
      const binary = atob(encoded);
      return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
    }

    const escaped = encoded
      .replace(/_/g, " ")
      .replace(/=([a-f0-9]{2})/gi, (_, hex) => `%${hex}`);
    try {
      return decodeURIComponent(escaped);
    } catch {
      return encoded;
    }
  });
}

function extractCodes(text) {
  const normalized = normalizeText(text)
    .replace(/=\r?\n/g, "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ");

  const candidates = [];
  const keywordPattern =
    "(?:code|otp|passcode|verification|verify|login|security|authentication|one-time|one time|2fa|k[oó]d|jelsz[oó]|ellen[oő]rz[oő]|hiteles[ií]t|g[üu]venlik|do[gğ]rulama|tek kullan[iı]ml[iı]k|giri[sş])";
  const nearKeyword = new RegExp(`${keywordPattern}.{0,80}?([0-9][0-9\\\\s.-]{2,14}[0-9])`, "giu");

  for (const match of normalized.matchAll(nearKeyword)) {
    candidates.push(cleanCode(match[1]));
  }

  for (const match of normalized.matchAll(/\b([0-9]{4,8})\b/g)) {
    candidates.push(cleanCode(match[1]));
  }

  return [...new Set(candidates.filter(isLikelyCode))];
}

function cleanCode(value) {
  return String(value).replace(/\D/g, "");
}

function isLikelyCode(value) {
  return /^[0-9]{4,8}$/.test(value) && !/^(19|20)\d{2}$/.test(value);
}

function normalizeText(text) {
  return decodeMimeWords(decodeHtml(text))
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "");
}

function decodeHtml(value) {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([a-f0-9]+);/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16)));
}
