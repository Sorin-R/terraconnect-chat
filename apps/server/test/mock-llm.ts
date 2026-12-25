import Fastify, { type FastifyInstance } from "fastify";

/** A scripted fake of the OpenAI-compatible and Anthropic APIs, plus a tiny website to crawl. */
export type Scripted =
  | { text: string }
  | { tool: { name: string; args: Record<string, unknown> }; text?: string }
  | { status: number }
  /** Streams a piece of an answer, then breaks off with an error. */
  | { breaksAfter: string }
  /** Waits for this promise before answering. */
  | { text: string; after: Promise<unknown> };

export interface MockLlm {
  url: string;
  openaiQueue: Scripted[];
  anthropicQueue: Scripted[];
  requests: { path: string; body: any }[];
  /** EmailJS sends received, and how many upcoming sends should fail. */
  emails: any[];
  emailFailures: { count: number };
  /** Terra Forms posts received; reject = answer 422 to the next ones; fail = answer 503. */
  terra: { posts: { id: string; origin?: string; body: any }[]; reject: number; fail: number; seen: Set<string> };
  close: () => Promise<void>;
}

/** Deterministic 64-dimension "embedding": hashed bag of words, so similar texts land near each other. */
export function fakeEmbedding(text: string): number[] {
  const v = new Array(64).fill(0);
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let h = 0;
    for (const c of w) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % 64] += 1;
  }
  const norm = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1;
  return v.map((x) => x / norm);
}

function sse(chunks: unknown[]): string {
  return chunks.map((c) => `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`).join("");
}

export async function startMockLlm(): Promise<MockLlm> {
  const app: FastifyInstance = Fastify();
  const state = { openaiQueue: [] as Scripted[], anthropicQueue: [] as Scripted[], requests: [] as { path: string; body: any }[] };

  app.post("/v1/chat/completions", async (req, reply) => {
    state.requests.push({ path: "openai", body: req.body });
    const s = state.openaiQueue.shift() ?? { text: "Default answer." };
    if ("status" in s) return reply.code(s.status).send({ error: { message: "mock failure" } });
    const body = req.body as { model: string; temperature?: number; max_tokens?: number };
    if (body.model.startsWith("reasoning")) {
      // The way OpenAI's reasoning models answer to the classic settings.
      const refused = body.max_tokens !== undefined ? "'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." : body.temperature !== undefined ? "'temperature' does not support 0.2 with this model." : null;
      if (refused) {
        state.openaiQueue.unshift(s);
        return reply.code(400).send({ error: { message: `Unsupported parameter: ${refused}` } });
      }
    }
    if ("after" in s) await s.after;
    const chunks: unknown[] = [];
    if ("breaksAfter" in s) {
      chunks.push({ choices: [{ delta: { content: s.breaksAfter } }] }, { error: { message: "overloaded" } });
    } else if ("tool" in s) {
      if (s.text) chunks.push({ choices: [{ delta: { content: s.text } }] });
      const args = JSON.stringify(s.tool.args);
      chunks.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: s.tool.name, arguments: args.slice(0, 5) } }] } }] });
      chunks.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(5) } }] } }] });
    } else {
      const mid = Math.ceil(s.text.length / 2);
      chunks.push({ choices: [{ delta: { content: s.text.slice(0, mid) } }] });
      chunks.push({ choices: [{ delta: { content: s.text.slice(mid) } }] });
    }
    chunks.push({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } });
    chunks.push("[DONE]");
    reply.header("content-type", "text/event-stream").send(sse(chunks));
  });

  app.post("/v1/messages", async (req, reply) => {
    state.requests.push({ path: "anthropic", body: req.body });
    const s = state.anthropicQueue.shift() ?? { text: "Default Claude answer." };
    if ("status" in s) return reply.code(s.status).send({ type: "error", error: { message: "mock failure" } });
    if ("breaksAfter" in s) throw new Error("only scripted for the OpenAI-compatible API");
    const body = req.body as { model: string; temperature?: number };
    if (body.model.startsWith("claude-new") && body.temperature !== undefined) {
      state.anthropicQueue.unshift(s);
      return reply.code(400).send({ type: "error", error: { message: "`temperature` is not supported for this model." } });
    }
    const events: unknown[] = [{ type: "message_start", message: { usage: { input_tokens: 90, output_tokens: 1 } } }];
    let idx = 0;
    const text = "tool" in s ? s.text : s.text;
    if (text) {
      events.push({ type: "content_block_start", index: idx, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index: idx, delta: { type: "text_delta", text } });
      events.push({ type: "content_block_stop", index: idx });
      idx++;
    }
    if ("tool" in s) {
      events.push({ type: "content_block_start", index: idx, content_block: { type: "tool_use", id: "toolu_1", name: s.tool.name, input: {} } });
      events.push({ type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: JSON.stringify(s.tool.args) } });
      events.push({ type: "content_block_stop", index: idx });
    }
    events.push({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 15 } });
    events.push({ type: "message_stop" });
    reply.header("content-type", "text/event-stream").send(sse(events));
  });

  const emails: any[] = [];
  const emailFailures = { count: 0 };
  app.post("/api/v1.0/email/send", async (req, reply) => {
    if (emailFailures.count > 0) {
      emailFailures.count--;
      return reply.code(503).send("Service unavailable");
    }
    emails.push(req.body);
    return reply.type("text/plain").send("OK");
  });

  const terra = { posts: [] as { id: string; origin?: string; body: any }[], reject: 0, fail: 0, seen: new Set<string>() };
  const TERRA_KEY = "Bearer tf_0123456789abcdef0123456789abcdef";
  app.get("/f/:id", async (req, reply) => {
    if (req.headers.authorization !== TERRA_KEY) return reply.code(401).send({ error: "Valid form key required." });
    const s = (description: string, extra: object = {}) => ({ type: "string", description, ...extra });
    return {
      name: "Website chat enquiry",
      parameters: {
        type: "object",
        properties: {
          submissionId: { type: "string", format: "uuid" },
          answers: {
            type: "object",
            additionalProperties: false,
            required: ["name", "email", "service", "details"],
            properties: {
              name: s("Full name", { maxLength: 500 }),
              email: s("Email address", { format: "email", maxLength: 254 }),
              phone: s("Phone number", { pattern: "^(?=(?:\\D*\\d){5})[+() .\\d-]{5,45}$" }),
              service: { type: "string", description: "Service", enum: ["Website development", "AI integration", "Consultation", "Other"] },
              budget: s("Budget", { maxLength: 500 }),
              signed: { type: "string", const: "yes", description: "I agree" },
              conversation: s("Conversation link", { format: "uri", maxLength: 500 }),
              details: s("How can we help?", { maxLength: 12000 }),
            },
          },
        },
      },
    };
  });
  app.post("/f/:id", async (req, reply) => {
    if (req.headers.authorization !== TERRA_KEY) return reply.code(401).send({ error: "Valid form key required." });
    if (terra.fail > 0) {
      terra.fail--;
      return reply.code(503).type("text/html").send("<!doctype html><html>down</html>");
    }
    if (terra.reject > 0) {
      terra.reject--;
      return reply.code(422).send({ error: "Email is required" });
    }
    const body = req.body as { submissionId: string };
    // Like Terra Forms: the same submissionId is accepted again but stored once.
    if (!terra.seen.has(body.submissionId)) {
      terra.seen.add(body.submissionId);
      terra.posts.push({ id: (req.params as { id: string }).id, origin: req.headers.origin, body });
    } else if (terra.posts.find((p) => p.body.submissionId === body.submissionId && JSON.stringify(p.body) !== JSON.stringify(body))) {
      return reply.code(409).send({ error: "Submission ID already used." });
    }
    return { received: true };
  });

  app.post("/v1/embeddings", async (req) => {
    const body = req.body as { input: string[] };
    state.requests.push({ path: "embeddings", body });
    return { data: body.input.map((t, i) => ({ index: i, embedding: fakeEmbedding(t) })), usage: { prompt_tokens: 10 } };
  });

  app.get("/site/services", async (_req, reply) =>
    reply.type("text/html").send(`<!doctype html><html><head><title>Cyber Security Services</title></head><body>
      <nav>Home | About | Contact</nav><script>var x = 1;</script>
      <main><h1>Cyber Security</h1><p>We run Cyber Essentials certification projects for London businesses, usually completed within two weeks.</p>
      <p>Penetration testing is available from &pound;1,500.</p></main><footer>Copyright</footer></body></html>`),
  );
  app.get("/site/sitemap.xml", async (_req, reply) =>
    reply.type("application/xml").send(`<?xml version="1.0"?><urlset><url><loc>${url}/site/services</loc></url></urlset>`),
  );

  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  return {
    url,
    get openaiQueue() {
      return state.openaiQueue;
    },
    get anthropicQueue() {
      return state.anthropicQueue;
    },
    get requests() {
      return state.requests;
    },
    emails,
    emailFailures,
    terra,
    close: () => app.close(),
  };
}
