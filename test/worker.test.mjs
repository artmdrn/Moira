import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import worker from "../cloudflare-email-worker.js";

const env = {
  MOIRA_AGENT_URL: "https://moira.example/moira-agent",
  MOIRA_AGENT_SECRET: "secret",
  FALLBACK_EMAIL: "home@example.com",
  CODE_FORWARD_EMAIL: "phone@example.com",
  EXPORT_EMAIL_TOKEN: "tulip-orbit",
};
const realFetch = globalThis.fetch;
let calls;
beforeEach(() => {
  calls = {};
  globalThis.fetch = async (url, options) => {
    calls[new URL(url).pathname.replace("/moira-agent", "")] = JSON.parse(options.body);
    return new Response("{}");
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function receive(raw, { broken = [] } = {}) {
  const forwarded = [];
  let rejected = null;
  await worker.email(
    {
      raw: new Blob([raw.replace(/\n/g, "\r\n")]).stream(),
      forward: async (address) => {
        if (broken.includes(address)) throw new Error("not verified");
        forwarded.push(address);
      },
      setReject: (reason) => {
        rejected = reason;
      },
    },
    env,
  );
  return { forwarded, rejected };
}

const HEADERS = `Message-ID: <20261224103355.48213377@mail.example>
Date: Thu, 24 Dec 2026 10:33:55 +0000
MIME-Version: 1.0`;

test("Oura's code comes from the text, not from numbers in the headers", async () => {
  const html = `<style>.a{color:#123456}</style><p>Your Oura login c=\node is <b>77=\n1204</b></p>`;
  const { forwarded } = await receive(`From: Oura <no-reply@ouraring.com>
${HEADERS}
Subject: Sign in to Oura
Content-Type: multipart/alternative; boundary="b1"

--b1
Content-Type: text/html; charset=utf-8
Content-Transfer-Encoding: quoted-printable

${html}
--b1--
`);
  assert.deepEqual(calls["/otp"], { code: "771204" });
  assert.deepEqual(forwarded, ["home@example.com", "phone@example.com"]);
});

test("base64 text and encoded subject", async () => {
  const body = Buffer.from("Az Oura belépési kódod: 482 913").toString("base64");
  await receive(`From: Oura <no-reply@ouraring.com>
${HEADERS}
Subject: =?utf-8?B?${Buffer.from("Belépési kód").toString("base64")}?=
Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: base64

${body}
`);
  assert.deepEqual(calls["/otp"], { code: "482913" });
  assert.equal(calls["/email-event"].subject, "Belépési kód");
});

test("ordinary mail is not mistaken for a code, nor 'courage' for Oura", async () => {
  const plain = await receive(`From: Shop <shop@example.com>
${HEADERS}
Subject: Invoice 48213377

Thank you for your courage. Total: 12345 EUR.
`);
  assert.deepEqual(plain.forwarded, ["home@example.com"]);

  const other = await receive(`From: Bank <bank@example.com>
${HEADERS}
Subject: Security code

Have courage. Your code is 555666.
`);
  assert.deepEqual(other.forwarded, ["home@example.com", "phone@example.com"]);
  assert.deepEqual(Object.keys(calls), ["/email-event"]);
});

test("'your data is ready' starts the download", async () => {
  await receive(`From: Oura <no-reply@ouraring.com>
${HEADERS}
Subject: Oura

Your data is ready to download in Membership Hub. Login to see it.
`);
  assert.deepEqual(Object.keys(calls).sort(), ["/email-event", "/start"]);
});

const withZip = (subject) => `From: Me <me@example.com>
${HEADERS}
Subject: ${subject}
Content-Type: multipart/mixed; boundary=outer

--outer
Content-Type: multipart/alternative; boundary=outer-inner

--outer-inner
Content-Type: text/plain

Here it is
--outer-inner--
--outer
Content-Type: application/zip; name="oura.zip"
Content-Disposition: attachment; filename="oura.zip"
Content-Transfer-Encoding: base64

UEsDBCBu
b3Q=
--outer--
`;

test("an export needs the secret word in the subject", async () => {
  await receive(withZip("Oura data export"));
  assert.deepEqual(Object.keys(calls), ["/email-event"]);
  assert.equal(calls["/email-event"].attachmentReceived, false);

  await receive(withZip("tulip-orbit"));
  assert.deepEqual(calls["/debug-export"], { filename: "oura.zip", contentBase64: "UEsDBCBub3Q=" });
  assert.doesNotMatch(JSON.stringify(calls["/email-event"]), /tulip/);
});

test("mail is bounced when it cannot be delivered anywhere", async () => {
  const mail = `From: a@example.com\n${HEADERS}\nSubject: Code 123456\n\nhello\n`;
  assert.equal((await receive(mail, { broken: ["phone@example.com"] })).rejected, null);
  assert.match((await receive(mail, { broken: ["home@example.com", "phone@example.com"] })).rejected, /cannot deliver/);
});

test("Moira being down does not stop the mail", async () => {
  globalThis.fetch = async () => {
    throw new Error("down");
  };
  const { forwarded } = await receive(`From: a@example.com\n${HEADERS}\nSubject: Hi\n\nhello\n`);
  assert.deepEqual(forwarded, ["home@example.com"]);
});
