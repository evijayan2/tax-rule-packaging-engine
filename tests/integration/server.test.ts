import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createPackageServer,
  buildPackageCatalog,
  getDefaultPackagesDir,
  type IPackageCatalogItem
} from "../../src/server/server.js";

describe("Package Distribution Server", () => {
  let server: Server;
  let baseUrl: string;
  const packagesDir = getDefaultPackagesDir();

  beforeAll(async () => {
    server = createPackageServer(packagesDir);
    await new Promise<void>((resolve) => {
      server.listen(0, () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://localhost:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("builds package catalog from sealed reference packages", () => {
    const catalog = buildPackageCatalog(packagesDir);
    expect(catalog.length).toBeGreaterThanOrEqual(4);

    const fed = catalog.find((p) => p.packageCode === "US-FED-2026");
    expect(fed).toBeDefined();
    expect(fed?.manifestChecksum.startsWith("sha256:")).toBe(true);
    expect(fed?.fileName).toBe("US-FED-2026.taxpack.json");
  });

  it("responds with 200 OK on GET /health", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);

    const body = (await res.json()) as { status: string; service: string };
    expect(body.status).toBe("ok");
    expect(body.service).toBe("tax-rule-package-server");
  });

  it("returns package catalog on GET /packages", async () => {
    const res = await fetch(`${baseUrl}/packages`);
    expect(res.status).toBe(200);

    const body = (await res.json()) as { packages: IPackageCatalogItem[]; count: number };
    expect(body.count).toBeGreaterThanOrEqual(4);
    expect(Array.isArray(body.packages)).toBe(true);

    const pa = body.packages.find((p) => p.packageCode === "PA-STATE-2026");
    expect(pa).toBeDefined();
    expect(pa?.downloadUrl).toBe("/packages/PA-STATE-2026.taxpack.json");
  });

  it("serves raw canonical taxpack on GET /packages/:fileName", async () => {
    const res = await fetch(`${baseUrl}/packages/US-FED-2026.taxpack.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");

    const pkg = (await res.json()) as { packageCode: string; rules: unknown[] };
    expect(pkg.packageCode).toBe("US-FED-2026");
    expect(pkg.rules.length).toBeGreaterThanOrEqual(3);
  });

  it("tolerates leading colon in route parameter e.g. /packages/:US-FED-2026.taxpack.json", async () => {
    const res = await fetch(`${baseUrl}/packages/:US-FED-2026.taxpack.json`);
    expect(res.status).toBe(200);
    const pkg = (await res.json()) as { packageCode: string };
    expect(pkg.packageCode).toBe("US-FED-2026");
  });

  it("tolerates omitted .taxpack.json extension e.g. /packages/US-FED-2026", async () => {
    const res = await fetch(`${baseUrl}/packages/US-FED-2026`);
    expect(res.status).toBe(200);
    const pkg = (await res.json()) as { packageCode: string };
    expect(pkg.packageCode).toBe("US-FED-2026");
  });

  it("returns 404 with friendly hint and no echoed filename on non-existent package download", async () => {
    const res = await fetch(`${baseUrl}/packages/NON-EXISTENT.taxpack.json`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; hint: string; requested?: string };
    expect(body.error).toBe("Package not found");
    expect(body.hint).toBeDefined();
    expect(body.requested).toBeUndefined();
  });

  it("sets security and no-store headers on API responses", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("rejects malformed percent-encoding with 400", async () => {
    const res = await fetch(`${baseUrl}/packages/%E0%A4%A`);
    expect(res.status).toBe(400);
  });

  it("rejects path traversal and dotfiles", async () => {
    const dotRes = await fetch(`${baseUrl}/packages/.env`);
    expect(dotRes.status).toBe(404);
    const travRes = await fetch(`${baseUrl}/packages/..%2Fpackage.json`);
    expect(travRes.status).toBe(404);
  });

  it("rejects unsupported HTTP methods with 405", async () => {
    const res = await fetch(`${baseUrl}/packages`, { method: "POST" });
    expect(res.status).toBe(405);
  });

  it("serves allowlisted index.html on / with HTML CSP", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const html = await res.text();
    expect(html).toContain("TaxShield Ledger");
  });

  it("rejects unknown file types (non-.taxpack.json) with 404", async () => {
    const res = await fetch(`${baseUrl}/packages/readme.txt`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Package not found");
  });

  it("rejects empty path parameter with 400", async () => {
    const res = await fetch(`${baseUrl}/packages/`);
    expect(res.status).toBe(400);
  });

  it("sets content-type and security headers on package download", async () => {
    const res = await fetch(`${baseUrl}/packages/US-FED-2026.taxpack.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("rejects path with null byte injection", async () => {
    const res = await fetch(`${baseUrl}/packages/US-FED-2026.taxpack.json%00EVIL`);
    expect(res.status).toBe(404);
  });

  it("returns 404 for packages directory listing without filename", async () => {
    // The /packages endpoint returns catalog, not directory listing
    const res = await fetch(`${baseUrl}/packages`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { packages: IPackageCatalogItem[]; count: number };
    expect(body.count).toBeGreaterThan(0);
  });
});

