import http from "node:http";

export interface CapturedRequest {
  method: string;
  userAgent?: string;
  body: any;
}

export class FakeCloudCodeUpstream {
  readonly requests: CapturedRequest[] = [];
  readonly streamBodies: any[] = [];
  private server = http.createServer((req, res) => void this.handle(req, res));
  baseURL = "";

  constructor(private readonly rejectStream = false) {}

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (address && typeof address === "object") this.baseURL = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private json(res: http.ServerResponse, value: unknown, status = 200): void {
    const body = JSON.stringify(value);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  }

  private sse(res: http.ServerResponse, text: string | null, promptTokens: number): void {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const parts = text === null
      ? [{ thoughtSignature: "signed-live-turn" }, { functionCall: { name: "workspace_diff", args: { path: "src" } } }]
      : [{ text }];
    res.write(`data: ${JSON.stringify({
      response: {
        candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: promptTokens, candidatesTokenCount: 4, totalTokenCount: promptTokens + 4 },
        modelVersion: "fixture-gemini",
        responseId: "response-fixture",
      },
      traceId: "trace-fixture",
    })}\n\n`);
    res.end();
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : {};
    const [endpoint] = (req.url ?? "").split("?");
    const method = endpoint?.replace("/v1internal:", "") ?? "";
    this.requests.push({ method, userAgent: req.headers["user-agent"], body });

    if (method === "loadCodeAssist") {
      this.json(res, { cloudaicompanionProject: "fixture-project", tier: { id: "free-tier", name: "Antigravity" } });
      return;
    }
    if (method === "fetchAvailableModels") {
      this.json(res, {
        defaultAgentModelId: "fixture-gemini",
        models: {
          "fixture-gemini": {
            displayName: "Fixture Gemini",
            maxTokens: 1_000_000,
            quotaInfo: { remainingFraction: 0.8, resetTime: "2026-12-08T00:00:00Z" },
          },
        },
      });
      return;
    }
    if (method === "retrieveUserQuotaSummary") {
      this.json(res, {
        groups: [{ displayName: "Gemini models", buckets: [{ window: "weekly", remainingFraction: 0.8 }] }],
      });
      return;
    }
    if (method === "streamGenerateContent") {
      if (this.rejectStream) {
        this.json(res, { error: { message: "fixture failover" } }, 404);
        return;
      }
      this.streamBodies.push(body);
      const encoded = JSON.stringify(body.request?.contents ?? []);
      if (encoded.includes("Builder -> Architect Consultation")) {
        this.sse(res, "Consult response", 3);
      } else if (encoded.includes("functionResponse")) {
        this.sse(res, "Done with tools", 2);
      } else {
        this.sse(res, null, 1);
      }
      return;
    }
    this.json(res, { error: { message: `Unexpected ${req.url}` } }, 404);
  }
}
