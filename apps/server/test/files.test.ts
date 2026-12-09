import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Sql } from "../src/db/index.js";
import { extractFileText } from "../src/ai/extract.js";
import { auth, registerOwner, setup } from "./helpers.js";

/** A minimal one-page PDF with the given text. */
function makePdf(text: string): Buffer {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, "latin1");
}

function multipart(files: { name: string; data: Buffer }[]) {
  const boundary = "----tcboundary";
  const parts = files.map((f) =>
    Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      f.data,
      Buffer.from("\r\n"),
    ]),
  );
  return { body: Buffer.concat([...parts, Buffer.from(`--${boundary}--\r\n`)]), type: `multipart/form-data; boundary=${boundary}` };
}

let app: FastifyInstance;
let sql: Sql;
let owner: Awaited<ReturnType<typeof registerOwner>>;
let siteId: string;

beforeAll(async () => {
  ({ app, sql } = await setup());
  owner = await registerOwner(app);
  siteId = (
    await app.inject({ method: "POST", url: `/workspaces/${owner.workspaceId}/sites`, headers: auth(owner.accessToken), payload: { name: "T", allowedDomains: [] } })
  ).json().id;
});
afterAll(async () => {
  await app.close();
  await sql.end();
});

const waitReady = async (id: string) => {
  for (let i = 0; i < 100; i++) {
    const [s] = await sql<{ status: string }[]>`select status from kb_sources where id = ${id}`;
    if (s!.status === "ready" || s!.status === "error") return s!.status;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("not indexed");
};

describe("file extraction", () => {
  it("reads PDF text", async () => {
    expect(await extractFileText("price-guide.pdf", makePdf("Server maintenance costs 120 pounds per month"))).toContain("Server maintenance costs 120 pounds");
  });
  it("rejects old Word and unknown files with a clear message", async () => {
    await expect(extractFileText("old.doc", Buffer.from("x"))).rejects.toThrow(".docx");
    await expect(extractFileText("pic.png", Buffer.from("x"))).rejects.toThrow("Unsupported");
    await expect(extractFileText("empty.txt", Buffer.from("  "))).rejects.toThrow("No readable text");
  });
});

describe("knowledge uploads and edits", () => {
  it("uploads files, indexes them and reports the ones that failed", async () => {
    const { body, type } = multipart([
      { name: "Price guide.pdf", data: makePdf("Server maintenance costs 120 pounds per month") },
      { name: "sla.md", data: Buffer.from("# SLA\nCritical incidents get a response within 1 hour, 24/7.") },
      { name: "old.doc", data: Buffer.from("binary") },
    ]);
    const res = await app.inject({ method: "POST", url: `/sites/${siteId}/kb/files`, headers: { ...auth(owner.accessToken), "content-type": type }, payload: body });
    expect(res.statusCode).toBe(201);
    const out = res.json();
    expect(out.added.map((a: { fileName: string }) => a.fileName)).toEqual(["Price guide.pdf", "sla.md"]);
    expect(out.failed[0].fileName).toBe("old.doc");
    for (const a of out.added) expect(await waitReady(a.id)).toBe("ready");
    const hits = (await app.inject({ method: "POST", url: `/sites/${siteId}/kb/search`, headers: auth(owner.accessToken), payload: { query: "critical incident response" } })).json();
    expect(hits[0].title).toBe("sla");
  });

  it("edits a Q&A entry and re-indexes it", async () => {
    const { ids } = (
      await app.inject({ method: "POST", url: `/sites/${siteId}/kb/sources`, headers: auth(owner.accessToken), payload: { kind: "qa", question: "Opening hours?", answer: "9 to 5" } })
    ).json();
    await waitReady(ids[0]);
    const res = await app.inject({ method: "PATCH", url: `/kb/sources/${ids[0]}`, headers: auth(owner.accessToken), payload: { title: "Opening hours?", content: "Monday to Friday, 9:00 to 17:30" } });
    expect(res.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    await waitReady(ids[0]);
    const [c] = await sql<{ content: string }[]>`select content from kb_chunks where source_id = ${ids[0]}`;
    expect(c!.content).toContain("17:30");
    const detail = (await app.inject({ method: "GET", url: `/kb/sources/${ids[0]}`, headers: auth(owner.accessToken) })).json();
    expect(detail.content).toBe("Monday to Friday, 9:00 to 17:30");
  });
});
