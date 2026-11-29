import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRouterClient } from "@orpc/server";
import type { AdapterContext, ArtifactStore } from "@rakazo/adapter-kit";
import { DesktopSandboxProvider } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { strToU8, zipSync } from "fflate";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { fileServiceDeps } from "../routes/files.js";
import { mountFileRoutes } from "./file-http.js";
import { fileLinkKey, signFileLink } from "./file-links.js";

const enabled = Boolean(process.env.VERIFY_DATABASE && process.env.DATABASE_URL);

/**
 * Fork (FORK.md 1.47). The Files library through the router and the signed routes, on a real
 * database and a real desktop computer provider: who may read, what a link opens, and that no
 * path a client sends can leave the two folders.
 */
describe.skipIf(!enabled)("files library and signed links (PostgreSQL)", () => {
  const suffix = randomUUID().slice(0, 8);
  const SECRET = "files-test-secret";
  const key = fileLinkKey(SECRET);
  const ids = {
    org: `files-org-${suffix}`,
    otherOrg: `files-other-org-${suffix}`,
    space: `files-space-${suffix}`,
    otherSpace: `files-other-space-${suffix}`,
    user: `files-user-${suffix}`,
    stranger: `files-stranger-${suffix}`,
    bot: `files-bot-${suffix}`,
    otherBot: `files-other-bot-${suffix}`,
  };
  const owner: Actor = {
    spaceId: ids.space,
    userId: ids.user,
    email: `${ids.user}@example.test`,
    isDeploymentOwner: false,
  };
  const stranger: Actor = {
    spaceId: ids.otherSpace,
    userId: ids.stranger,
    email: `${ids.stranger}@example.test`,
    isDeploymentOwner: false,
  };
  const blobs = new Map<string, Uint8Array>();
  const artifacts = {
    async put(input: { bytes: Uint8Array }) {
      const id = `blob-${blobs.size + 1}-${suffix}`;
      blobs.set(id, input.bytes);
      return { id, hash: "" };
    },
    async get(id: string) {
      const bytes = blobs.get(id);
      if (!bytes) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return bytes;
    },
    async remove(id: string) {
      blobs.delete(id);
    },
  } as unknown as ArtifactStore;
  const context = {
    operationId: "op",
    traceId: "t",
    spaceId: ids.space,
    userId: ids.user,
    signal: new AbortController().signal,
  } as AdapterContext;

  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let root: string;
  let home: string;
  let provider: DesktopSandboxProvider;
  let app: Hono;
  let converterCalls = 0;
  let converter: ReturnType<typeof createServer>;
  const previousConverter = process.env.ARTIFACT_CONVERTER_URL;
  const fileIds: Record<string, string> = {};
  const big = randomBytes(1_300_000);

  const deps = () =>
    ({
      prisma,
      artifacts,
      sandbox: provider,
      home: { list: async () => [], readFile: async () => "" },
      events: { notify: async () => undefined },
      env: {
        webOrigin: "http://localhost:5173",
        screenProxySecret: SECRET,
        defaultProvider: "fake",
        defaultModel: "fake",
      },
      dataDir: "/tmp/files-db-test",
    }) as unknown as RouterDeps;
  const client = (actor: Actor) => createRouterClient(createRouter(deps()), { context: { actor } });
  const as = <T>(actor: Actor, fn: (rpc: ReturnType<typeof client>) => Promise<T>) =>
    runAsTenant(actor, () => fn(client(actor)));
  const get = async (url: string, headers?: Record<string, string>) =>
    app.request(url, { headers });

  beforeAll(async () => {
    converter = createServer((request, response) => {
      converterCalls += 1;
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/pdf" });
        response.end("%PDF-1.7 converted");
      });
    });
    await new Promise<void>((resolve) => converter.listen(0, "127.0.0.1", resolve));
    process.env.ARTIFACT_CONVERTER_URL = `http://127.0.0.1:${(converter.address() as AddressInfo).port}`;

    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    system = asSystem(prisma);
    root = await mkdtemp(path.join(tmpdir(), "files-pg-"));
    provider = new DesktopSandboxProvider({ root });
    const computer = await provider.provision({ botId: `home-${suffix}`, homePath: "" }, context);
    home = computer.providerRef as string;
    await mkdir(path.join(home, "bots", ids.bot, "out"), { recursive: true });
    await mkdir(path.join(home, "shared", "brand"), { recursive: true });
    await writeFile(
      path.join(home, "bots", ids.bot, "out", "REPORT.md"),
      "# Report\n\nAll **good**.",
    );
    await writeFile(path.join(home, "bots", ids.bot, ".env"), "KEY=1");
    await writeFile(
      path.join(home, "shared", "brand", "logo.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    await writeFile(path.join(home, "shared", "episode.mp4"), big);
    await writeFile(path.join(root, "outside.txt"), "outside the workspace");
    await symlink(path.join(root, "outside.txt"), path.join(home, "shared", "leak.txt"));

    for (const [user, org, space] of [
      [ids.user, ids.org, ids.space],
      [ids.stranger, ids.otherOrg, ids.otherSpace],
    ] as const) {
      await system.user.create({ data: { id: user, name: user, email: `${user}@example.test` } });
      await system.organization.create({
        data: { id: org, name: org, slug: org, createdAt: new Date() },
      });
      await system.space.create({
        data: {
          id: space,
          organizationId: org,
          name: "General",
          isDefault: true,
          createdByUserId: user,
        },
      });
    }
    const row = await system.computer.create({
      data: {
        spaceId: ids.space,
        userId: ids.user,
        scope: "team",
        scopeKey: `files-scope-${suffix}`,
        homeKey: `files-home-${suffix}`,
        kind: computer.kind,
        providerRef: home,
        state: "running",
      },
    });
    await system.bot.create({
      data: {
        id: ids.bot,
        spaceId: ids.space,
        userId: ids.user,
        name: "Writer",
        color: "blue",
        computerId: row.id,
      },
    });
    await system.bot.create({
      data: {
        id: ids.otherBot,
        spaceId: ids.otherSpace,
        userId: ids.stranger,
        name: "Elsewhere",
        color: "red",
      },
    });

    const docx = zipSync({
      "word/document.xml": strToU8(
        "<w:document><w:p><w:r><w:t>Proposal text</w:t></w:r></w:p></w:document>",
      ),
    });
    const make = async (
      name: string,
      mimeType: string,
      bytes: Uint8Array,
      extra: Record<string, unknown> = {},
    ) => {
      const stored = await artifacts.put({ name, mimeType, bytes }, context);
      const created = await system.artifact.create({
        data: {
          spaceId: ids.space,
          userId: ids.user,
          botId: ids.bot,
          runId: `run-${suffix}`,
          name,
          mimeType,
          size: bytes.byteLength,
          hash: "h",
          storageKey: stored.id,
          ...extra,
        },
      });
      fileIds[name] = created.id;
    };
    await make(
      "REPORT.md",
      "text/markdown",
      strToU8("# Report\n\n<script>alert(1)</script>\n\nAll **good**."),
      { createdAt: new Date("2026-11-20T10:00:00Z"), workItemId: "work-1" },
    );
    await make(
      "page.html",
      "text/html",
      strToU8("<h1>Hi</h1><script>document.title='x'</script>"),
      { createdAt: new Date("2026-11-21T10:00:00Z") },
    );
    await make(
      "logo.svg",
      "image/svg+xml",
      strToU8('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      { createdAt: new Date("2026-11-22T10:00:00Z") },
    );
    await make(
      "Proposal.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      docx,
      { createdAt: new Date("2026-11-23T10:00:00Z") },
    );
    await make("episode.mp4", "video/mp4", strToU8("note"), {
      createdAt: new Date("2026-11-24T10:00:00Z"),
      size: big.byteLength,
      linkOnly: true,
      sourcePath: "shared/episode.mp4",
      origin: "auto",
    });
    await make("upload.png", "image/png", new Uint8Array([1, 2, 3]), {
      createdAt: new Date("2026-11-25T10:00:00Z"),
      runId: null,
    });

    app = new Hono();
    mountFileRoutes(
      app,
      fileServiceDeps({
        prisma,
        artifacts,
        sandbox: provider,
        home: { list: async () => [], readFile: async () => "" } as never,
        env: { screenProxySecret: SECRET },
      }),
    );
  });

  afterAll(async () => {
    if (previousConverter === undefined) delete process.env.ARTIFACT_CONVERTER_URL;
    else process.env.ARTIFACT_CONVERTER_URL = previousConverter;
    await new Promise((resolve) => converter?.close(resolve));
    if (system) {
      await system.organization.deleteMany({ where: { id: { in: [ids.org, ids.otherOrg] } } });
      await system.user.deleteMany({ where: { id: { in: [ids.user, ids.stranger] } } });
      await prisma.$disconnect();
      await db.pool.end();
    }
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("lists the library newest first and filters by agent, type, date, name, work item and maker", async () => {
    const names = async (input: Record<string, unknown>) =>
      (await as(owner, (rpc) => rpc.files.list(input))).items.map((file) => file.name);
    expect(await names({})).toEqual([
      "upload.png",
      "episode.mp4",
      "Proposal.docx",
      "logo.svg",
      "page.html",
      "REPORT.md",
    ]);
    expect(await names({ botId: ids.bot, madeByBots: true })).not.toContain("upload.png");
    expect(await names({ typeClass: "document" })).toEqual(["Proposal.docx", "REPORT.md"]);
    expect(await names({ typeClass: "image" })).toEqual(["upload.png", "logo.svg"]);
    expect(await names({ typeClass: "video" })).toEqual(["episode.mp4"]);
    expect(
      await names({ from: "2026-11-21T00:00:00.000Z", to: "2026-11-23T00:00:00.000Z" }),
    ).toEqual(["logo.svg", "page.html"]);
    expect(await names({ workItemId: "work-1" })).toEqual(["REPORT.md"]);
    expect(
      (await as(owner, (rpc) => rpc.files.search({ query: "repo" }))).items.map(
        (file) => file.name,
      ),
    ).toEqual(["REPORT.md"]);
    const first = await as(owner, (rpc) => rpc.files.list({ limit: 4 }));
    expect(first.items).toHaveLength(4);
    const second = await as(owner, (rpc) =>
      rpc.files.list({ limit: 4, cursor: first.nextCursor! }),
    );
    expect(second.items.map((file) => file.name)).toEqual(["page.html", "REPORT.md"]);
    expect(second.nextCursor).toBeNull();
    const linked = first.items.find((file) => file.name === "episode.mp4")!;
    expect(linked).toMatchObject({
      linkOnly: true,
      size: big.byteLength,
      previewKind: "video",
      origin: "auto",
    });
  });

  it("another Space's member sees none of it, by list, id, agent or folder", async () => {
    expect((await as(stranger, (rpc) => rpc.files.list({}))).items).toEqual([]);
    await expect(
      as(stranger, (rpc) => rpc.files.get({ fileId: fileIds["REPORT.md"]! })),
    ).rejects.toThrow();
    await expect(as(stranger, (rpc) => rpc.files.list({ botId: ids.bot }))).rejects.toThrow();
    await expect(
      as(stranger, (rpc) => rpc.files.browse({ botId: ids.bot, root: "home", path: "" })),
    ).rejects.toThrow();
    await expect(
      as(stranger, (rpc) =>
        rpc.files.pathLink({ botId: ids.bot, root: "home", path: "out/REPORT.md" }),
      ),
    ).rejects.toThrow();
    // A link signed with the real key but naming the stranger's Space finds no such file there.
    const crossed = signFileLink(
      key,
      {
        kind: "artifact",
        spaceId: ids.otherSpace,
        userId: ids.stranger,
        artifactId: fileIds["REPORT.md"]!,
      },
      Date.now() + 60_000,
    );
    expect((await get(`/api/v1/files/raw/${crossed}`)).status).toBe(404);
  });

  it("opens a file by its signed link, with no session, and renders it safely", async () => {
    const { file, links } = await as(owner, (rpc) =>
      rpc.files.get({ fileId: fileIds["REPORT.md"]! }),
    );
    expect(file.previewKind).toBe("markdown");
    expect(new Date(links.expiresAt).getTime()).toBeGreaterThan(Date.now());
    const view = await get(links.viewUrl);
    expect(view.status).toBe(200);
    const csp = view.headers.get("content-security-policy")!;
    expect(csp).toMatch(/^sandbox allow-scripts/);
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("default-src 'none'");
    expect(view.headers.get("x-content-type-options")).toBe("nosniff");
    const html = await view.text();
    expect(html).toContain("<h1>Report</h1>");
    expect(html).toContain("<strong>good</strong>");
    expect(html).not.toContain("<script>alert(1)");
    const raw = await get(links.rawUrl);
    expect(raw.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await raw.text()).toContain("# Report");
    const download = await get(links.downloadUrl);
    expect(download.headers.get("content-disposition")).toMatch(
      /^attachment; filename="REPORT.md"/,
    );
  });

  it("refuses an expired link, a changed link and a link to a deleted file", async () => {
    const target = {
      kind: "artifact" as const,
      spaceId: ids.space,
      userId: ids.user,
      artifactId: fileIds["REPORT.md"]!,
    };
    const expired = signFileLink(key, target, Date.now() - 1);
    for (const route of ["view", "raw", "pdf"]) {
      const response = await get(`/api/v1/files/${route}/${expired}`);
      expect(response.status, route).toBe(410);
    }
    const good = signFileLink(key, target, Date.now() + 60_000);
    const [prefix, payload, signature] = good.split(".");
    const body = {
      ...JSON.parse(Buffer.from(payload!, "base64url").toString()),
      i: fileIds["page.html"],
    };
    const forged = `${prefix}.${Buffer.from(JSON.stringify(body)).toString("base64url")}.${signature}`;
    expect((await get(`/api/v1/files/raw/${forged}`)).status).toBe(403);
    expect(
      (
        await get(
          `/api/v1/files/raw/${signFileLink(fileLinkKey("wrong"), target, Date.now() + 60_000)}`,
        )
      ).status,
    ).toBe(403);
    expect((await get("/api/v1/files/raw/not-a-token")).status).toBe(403);
    const gone = signFileLink(
      key,
      { ...target, artifactId: "no-such-artifact" },
      Date.now() + 60_000,
    );
    expect((await get(`/api/v1/files/raw/${gone}`)).status).toBe(404);
  });

  it("serves HTML sandboxed with the network closed and SVG with scripts off", async () => {
    const html = await as(owner, (rpc) => rpc.files.get({ fileId: fileIds["page.html"]! }));
    const page = await get(html.links.rawUrl);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("content-security-policy")).toMatch(
      /^sandbox allow-scripts; default-src 'none'/,
    );
    expect(page.headers.get("content-security-policy")).not.toContain("allow-same-origin");
    expect(await (await get(html.links.viewUrl)).text()).toContain('sandbox="allow-scripts"');
    const svg = await as(owner, (rpc) => rpc.files.get({ fileId: fileIds["logo.svg"]! }));
    const image = await get(svg.links.rawUrl);
    expect(image.headers.get("content-type")).toBe("image/svg+xml");
    expect(image.headers.get("content-security-policy")).toMatch(/^sandbox; default-src 'none'/);
    const saved = await get(svg.links.downloadUrl);
    expect(saved.headers.get("content-type")).toBe("application/octet-stream");
  });

  it("streams a file kept only as a link from the agent's computer, whole and by range", async () => {
    const { links } = await as(owner, (rpc) => rpc.files.get({ fileId: fileIds["episode.mp4"]! }));
    const whole = await get(links.rawUrl);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toBe("video/mp4");
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await whole.arrayBuffer()).equals(big)).toBe(true);
    const part = await get(links.rawUrl, { range: "bytes=70000-70099" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 70000-70099/${big.byteLength}`);
    expect(Buffer.from(await part.arrayBuffer()).equals(big.subarray(70_000, 70_100))).toBe(true);
    expect((await get(links.rawUrl, { range: `bytes=${big.byteLength}-` })).status).toBe(416);
    // The old RPC read says where to open it instead of returning the placeholder bytes.
    await expect(
      as(owner, (rpc) => rpc.artifacts.getById({ artifactId: fileIds["episode.mp4"]! })),
    ).rejects.toThrow(/Files/);
  });

  it("converts an office file to PDF once, and falls back to its text without a converter", async () => {
    const { links } = await as(owner, (rpc) =>
      rpc.files.get({ fileId: fileIds["Proposal.docx"]! }),
    );
    const view = await (await get(links.viewUrl)).text();
    expect(view).toContain("/api/v1/files/pdf/");
    const pdf = await get(links.viewUrl.replace("/view/", "/pdf/"));
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(await pdf.text()).toBe("%PDF-1.7 converted");
    await get(links.viewUrl);
    expect(converterCalls).toBe(1);
    expect(
      (await system.artifact.findUniqueOrThrow({ where: { id: fileIds["Proposal.docx"]! } }))
        .previewKey,
    ).toBeTruthy();

    const saved = process.env.ARTIFACT_CONVERTER_URL;
    delete process.env.ARTIFACT_CONVERTER_URL;
    try {
      await system.artifact.update({
        where: { id: fileIds["Proposal.docx"]! },
        data: { previewKey: null },
      });
      const plain = new Hono();
      mountFileRoutes(
        plain,
        fileServiceDeps({
          prisma,
          artifacts,
          sandbox: provider,
          home: {} as never,
          env: { screenProxySecret: SECRET },
        }),
      );
      const text = await (await plain.request(links.viewUrl)).text();
      expect(text).toContain("This shows the text only");
      expect(text).toContain("Proposal text");
    } finally {
      process.env.ARTIFACT_CONVERTER_URL = saved;
    }
  });

  it("browses the agent's folder and the shared folder, read-only", async () => {
    const homeRoot = await as(owner, (rpc) =>
      rpc.files.browse({ botId: ids.bot, root: "home", path: "" }),
    );
    expect(homeRoot.entries.map((entry) => [entry.name, entry.kind, entry.locked])).toEqual([
      ["out", "dir", false],
      [".env", "file", true],
    ]);
    const out = await as(owner, (rpc) =>
      rpc.files.browse({ botId: ids.bot, root: "home", path: "out" }),
    );
    expect(out.breadcrumb).toEqual([{ name: "out", path: "out" }]);
    expect(out.entries).toMatchObject([
      { name: "REPORT.md", path: "out/REPORT.md", kind: "file", previewKind: "markdown" },
    ]);
    const shared = await as(owner, (rpc) =>
      rpc.files.browse({ botId: ids.bot, root: "shared", path: "" }),
    );
    // The link that points out of the workspace (leak.txt) is not even listed.
    expect(shared.entries.map((entry) => entry.name)).toEqual(["brand", "episode.mp4"]);

    const link = await as(owner, (rpc) =>
      rpc.files.pathLink({ botId: ids.bot, root: "home", path: "out/REPORT.md" }),
    );
    expect(link).toMatchObject({ name: "REPORT.md", previewKind: "markdown" });
    expect(await (await get(link.links.rawUrl)).text()).toBe("# Report\n\nAll **good**.");
    expect(await (await get(link.links.viewUrl)).text()).toContain("<h1>Report</h1>");
    const video = await as(owner, (rpc) =>
      rpc.files.pathLink({ botId: ids.bot, root: "shared", path: "episode.mp4" }),
    );
    expect(Buffer.from(await (await get(video.links.rawUrl)).arrayBuffer()).equals(big)).toBe(true);
  });

  it("refuses every path that leaves the folder, a link out of it, and credential-looking files", async () => {
    for (const bad of [
      "..",
      "../",
      "out/../..",
      "out/../../../etc/passwd",
      "/etc/passwd",
      "~/x",
      "a\\..\\b",
    ]) {
      await expect(
        as(owner, (rpc) => rpc.files.browse({ botId: ids.bot, root: "home", path: bad })),
        bad,
      ).rejects.toThrow();
      await expect(
        as(owner, (rpc) => rpc.files.pathLink({ botId: ids.bot, root: "shared", path: bad })),
        bad,
      ).rejects.toThrow();
    }
    // "shared" as a home path would be another route into the shared folder; another agent's folder is not reachable at all.
    await expect(
      as(owner, (rpc) =>
        rpc.files.browse({ botId: ids.bot, root: "home", path: `../${ids.otherBot}` }),
      ),
    ).rejects.toThrow();
    await expect(
      as(owner, (rpc) => rpc.files.pathLink({ botId: ids.bot, root: "home", path: ".env" })),
    ).rejects.toThrow();
    // Even a link signed with the real key is checked again when it is used.
    for (const escaped of ["../../../etc/passwd", "out/../../../outside.txt", "/etc/passwd"]) {
      const token = signFileLink(
        key,
        {
          kind: "path",
          spaceId: ids.space,
          userId: ids.user,
          botId: ids.bot,
          root: "home",
          path: escaped,
        },
        Date.now() + 60_000,
      );
      const response = await get(`/api/v1/files/raw/${token}`);
      expect(response.status, escaped).toBe(400);
    }
    const secret = signFileLink(
      key,
      {
        kind: "path",
        spaceId: ids.space,
        userId: ids.user,
        botId: ids.bot,
        root: "home",
        path: ".env",
      },
      Date.now() + 60_000,
    );
    expect((await get(`/api/v1/files/raw/${secret}`)).status).toBe(403);
    // A link inside the shared folder that points outside the workspace: the provider refuses it.
    const leak = signFileLink(
      key,
      {
        kind: "path",
        spaceId: ids.space,
        userId: ids.user,
        botId: ids.bot,
        root: "shared",
        path: "leak.txt",
      },
      Date.now() + 60_000,
    );
    const leaked = await get(`/api/v1/files/raw/${leak}`).then(
      async (response) => ({
        status: response.status,
        body: await response.text().catch(() => ""),
      }),
      () => ({ status: 500, body: "" }),
    );
    expect(leaked.body).not.toContain("outside the workspace");
  });

  it("backfills past replies that name files: dry run writes nothing, apply links the files to the messages", async () => {
    const thread = await system.thread.create({
      data: { spaceId: ids.space, userId: ids.user, botId: ids.bot },
    });
    const post = (seq: number, text: string, daysAgo: number, extra: object[] = []) =>
      system.message.create({
        data: {
          threadId: thread.id,
          seq,
          role: "bot",
          botId: ids.bot,
          blocks: [{ kind: "text", text }, ...extra],
          createdAt: new Date(Date.now() - daysAgo * 86_400_000),
        },
      });
    const named = await post(
      1,
      "Done. The report is at out/REPORT.md, the logo at shared/brand/logo.svg, keys in .env and a draft at out/missing.md.",
      2,
    );
    const video = await post(2, "The episode is ready: `shared/episode.mp4`.", 3);
    await post(3, "Already attached: out/REPORT.md", 1, [
      {
        kind: "file",
        artifactId: fileIds["page.html"],
        mimeType: "text/html",
        name: "page.html",
        size: 1,
      },
    ]);
    await post(4, "Old news about out/REPORT.md", 40);
    await post(5, "No file here, just words.", 1);
    const before = await system.artifact.count({ where: { spaceId: ids.space } });

    const dry = await as(owner, (rpc) => rpc.files.backfill({ days: 7 }));
    expect(dry).toMatchObject({
      applied: false,
      scanned: 4,
      replies: 2,
      attached: 0,
      linked: 0,
      nextCursor: null,
    });
    expect(
      dry.items.find((item) => item.messageId === named.id)?.files.map((file) => file.name),
    ).toEqual(["REPORT.md", "logo.svg"]);
    expect(dry.reasons).toMatchObject({
      denied_secret_name: 1,
      not_found: 1,
      already_has_attachment: 1,
    });
    expect(await system.artifact.count({ where: { spaceId: ids.space } })).toBe(before);
    expect(
      JSON.stringify((await system.message.findUniqueOrThrow({ where: { id: named.id } })).blocks),
    ).not.toContain("artifactId");

    // With a 1 MB copy cap the 1.3 MB video is linked, not copied; the others are copied.
    const savedCap = process.env.ARTIFACT_AUTO_ATTACH_MAX_MB;
    process.env.ARTIFACT_AUTO_ATTACH_MAX_MB = "1";
    let applied: Awaited<ReturnType<ReturnType<typeof client>["files"]["backfill"]>>;
    try {
      applied = await as(owner, (rpc) => rpc.files.backfill({ days: 7, apply: true }));
    } finally {
      if (savedCap === undefined) delete process.env.ARTIFACT_AUTO_ATTACH_MAX_MB;
      else process.env.ARTIFACT_AUTO_ATTACH_MAX_MB = savedCap;
    }
    expect(applied).toMatchObject({ applied: true, replies: 2, attached: 2, linked: 1 });
    const rows = await system.artifact.findMany({
      where: { spaceId: ids.space, origin: "backfill" },
      orderBy: { name: "asc" },
    });
    expect(rows.map((row) => [row.name, row.messageId]).sort()).toEqual(
      [
        ["REPORT.md", named.id],
        ["episode.mp4", video.id],
        ["logo.svg", named.id],
      ].sort(),
    );
    const linkedRow = rows.find((row) => row.name === "episode.mp4")!;
    expect(linkedRow).toMatchObject({
      linkOnly: true,
      size: big.byteLength,
      sourcePath: "shared/episode.mp4",
    });
    const linkedFile = await as(owner, (rpc) => rpc.files.get({ fileId: linkedRow.id }));
    expect(Buffer.from(await (await get(linkedFile.links.rawUrl)).arrayBuffer()).equals(big)).toBe(
      true,
    );
    // Dated as the reply, so the library shows it where it belongs.
    expect(
      Math.abs(
        rows.find((row) => row.name === "REPORT.md")!.createdAt.getTime() -
          named.createdAt.getTime(),
      ),
    ).toBeLessThan(1000);
    const blocks = (await system.message.findUniqueOrThrow({ where: { id: named.id } }))
      .blocks as Array<{ kind: string; name?: string }>;
    expect(blocks.filter((block) => block.kind === "file").map((block) => block.name)).toEqual([
      "REPORT.md",
      "logo.svg",
    ]);
    expect(blocks[0]).toMatchObject({ kind: "text" });
    // Running it again adds nothing.
    const again = await as(owner, (rpc) => rpc.files.backfill({ days: 7, apply: true }));
    expect(again).toMatchObject({ replies: 0, attached: 0, linked: 0 });
    expect(await system.artifact.count({ where: { spaceId: ids.space, origin: "backfill" } })).toBe(
      3,
    );
    // Pages, and another Space sees none of it.
    const first = await as(owner, (rpc) => rpc.files.backfill({ days: 7, limit: 2 }));
    expect(first.scanned).toBe(2);
    expect(first.nextCursor).toBeTruthy();
    const rest = await as(owner, (rpc) =>
      rpc.files.backfill({ days: 7, limit: 2, cursor: first.nextCursor! }),
    );
    expect(rest.nextCursor).toBeNull();
    expect(
      (await as(stranger, (rpc) => rpc.files.backfill({ days: 7, apply: true }))).scanned,
    ).toBe(0);
  });
});
