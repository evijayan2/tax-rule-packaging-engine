import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, resolve, basename, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "../logger/logger.js";
import type { ITaxRulePackage } from "../domain/types.js";

export interface IPackageCatalogItem {
  packageCode: string;
  name: string;
  version: string;
  jurisdictionCode: string;
  manifestChecksum: string;
  ruleCount: number;
  sizeBytes: number;
  fileName: string;
  downloadUrl: string;
  generatedAt: string;
}

export interface IPackageServerOptions {
  packagesDir?: string;
  publicDir?: string;
  port?: number;
}

const MAX_URL_LENGTH = 2048;
const MAX_REQUEST_BODY_BYTES = 64 * 1024;
const ALLOWED_STATIC_FILES = new Map<string, { fileName: string; contentType: string }>([
  ["/", { fileName: "index.html", contentType: "text/html; charset=utf-8" }],
  ["/index.html", { fileName: "index.html", contentType: "text/html; charset=utf-8" }],
]);

// Rate limiter: max 100 requests per 15 minutes per IP
const rateLimitStore = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_MAX = 100;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

const API_CSP = "default-src 'none'; frame-ancestors 'none'";
const HTML_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

/**
 * Checks rate limit per IP address.
 * Returns true if rate limited, false if allowed.
 */
function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = rateLimitStore.get(ip);
  if (!entry) {
    rateLimitStore.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }
  if (now > entry.resetAt) {
    rateLimitStore.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }
  if (entry.count >= RATE_LIMIT_MAX) {
    return true; // rate limited
  }
  rateLimitStore.set(ip, { count: entry.count + 1, resetAt: entry.resetAt });
  return false;
}

/**
 * Cached package catalog - built once at startup and reused.
 * Avoids synchronous re-reads on every request.
 */
let packageCatalog: IPackageCatalogItem[] | null = null;
let catalogLastBuilt: number = 0;
const CATALOG_TTL_MS = 60 * 60 * 1000; // 1 hour cache

/**
 * Gets the package catalog, using cache if fresh.
 */
export function getPackageCatalog(packagesDir: string): IPackageCatalogItem[] {
  const now = Date.now();
  if (packageCatalog && now - catalogLastBuilt < CATALOG_TTL_MS) {
    return packageCatalog;
  }
  packageCatalog = buildPackageCatalog(packagesDir);
  catalogLastBuilt = now;
  return packageCatalog;
}

/**
 * Resolves the default packages directory location.
 */
export function getDefaultPackagesDir(): string {
  if (process.env.PACKAGES_DIR && existsSync(process.env.PACKAGES_DIR)) {
    return resolve(process.env.PACKAGES_DIR);
  }
  const cwdPackages = resolve(process.cwd(), "packages");
  if (existsSync(cwdPackages)) {
    return cwdPackages;
  }
  try {
    const currentDir = fileURLToPath(new URL(".", import.meta.url));
    const relativePackages = resolve(currentDir, "../../packages");
    if (existsSync(relativePackages)) {
      return relativePackages;
    }
  } catch {
    // fall through
  }
  return cwdPackages;
}

/**
 * Resolves the default public directory for allowlisted static UI files.
 */
function getDefaultPublicDir(): string {
  const cwdPublic = resolve(process.cwd(), "public");
  if (existsSync(cwdPublic)) {
    return cwdPublic;
  }
  try {
    const currentDir = fileURLToPath(new URL(".", import.meta.url));
    const relativePublic = resolve(currentDir, "../../public");
    if (existsSync(relativePublic)) {
      return relativePublic;
    }
  } catch {
    // fall through
  }
  return cwdPublic;
}

/**
 * Scans packages directory and compiles metadata for all sealed .taxpack.json files.
 */
export function buildPackageCatalog(packagesDir: string): IPackageCatalogItem[] {
  if (!existsSync(packagesDir)) {
    return [];
  }

  const files = readdirSync(packagesDir).filter((f) => !f.startsWith(".") && f.endsWith(".taxpack.json"));
  const items: IPackageCatalogItem[] = [];

  for (const fileName of files) {
    try {
      const fullPath = join(packagesDir, fileName);
      const stats = statSync(fullPath);
      const content = readFileSync(fullPath, "utf8");
      const pkg = JSON.parse(content) as ITaxRulePackage;

      items.push({
        packageCode: pkg.packageCode,
        name: pkg.name,
        version: pkg.version,
        jurisdictionCode: pkg.jurisdictionCode,
        manifestChecksum: pkg.manifestChecksum ?? "",
        ruleCount: pkg.rules?.length ?? 0,
        sizeBytes: stats.size,
        fileName,
        downloadUrl: `/packages/${encodeURIComponent(fileName)}`,
        generatedAt: pkg.generatedAt
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`Failed to inspect package file ${fileName}: ${msg}`);
    }
  }

  return items.sort((a, b) => a.packageCode.localeCompare(b.packageCode));
}

/**
 * Sets baseline security headers on every response.
 */
function setSecurityHeaders(res: ServerResponse, isHtml = false): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", isHtml ? HTML_CSP : API_CSP);
  if (!isHtml) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
  }
}

/**
 * Applies configurable allowlist CORS headers without reflecting arbitrary origins or wildcard credentials.
 */
function setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const configured = process.env.CORS_ALLOW_ORIGIN?.trim();
  if (configured) {
    const allowlist = configured.split(",").map((o) => o.trim()).filter(Boolean);
    const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    if (allowlist.includes("*")) {
      res.setHeader("Access-Control-Allow-Origin", "*");
    } else if (reqOrigin && allowlist.includes(reqOrigin)) {
      res.setHeader("Access-Control-Allow-Origin", reqOrigin);
      res.setHeader("Vary", "Origin");
    }
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

/**
 * Writes a JSON response with security headers.
 */
function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  setSecurityHeaders(res, false);
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

/**
 * Resolves safe file path strictly restricted to .taxpack.json files inside packagesDir.
 * Rejects path traversal, dotfiles, null bytes, and non-package extensions.
 */
function resolvePackagePath(fileName: string, packagesDir: string): { targetPath: string; safeName: string } | null {
  const normalized = fileName.replace(/^:+/, "").trim();
  if (
    !normalized ||
    normalized.includes("\0") ||
    normalized.includes("/") ||
    normalized.includes("\\") ||
    normalized.includes("..")
  ) {
    return null;
  }

  let safeName = basename(normalized);
  if (!safeName || safeName.startsWith(".")) {
    return null;
  }

  if (!safeName.endsWith(".taxpack.json")) {
    safeName = `${safeName}.taxpack.json`;
  }

  const resolvedDir = resolve(packagesDir);
  const targetPath = resolve(resolvedDir, safeName);

  if (!targetPath.startsWith(`${resolvedDir}${sep}`) || !existsSync(targetPath)) {
    return null;
  }

  try {
    const stats = statSync(targetPath);
    if (!stats.isFile()) return null;
  } catch {
    return null;
  }

  return { targetPath, safeName };
}

/**
 * Serves an allowlisted static file strictly inside publicDir with boundary checks.
 */
function handleStaticFile(pathname: string, publicDir: string, res: ServerResponse): boolean {
  const entry = ALLOWED_STATIC_FILES.get(pathname);
  if (!entry) return false;
  if (entry.fileName.startsWith(".") || entry.fileName.includes("..")) return false;

  const publicRoot = resolve(publicDir);
  const targetPath = resolve(publicRoot, entry.fileName);
  if (!targetPath.startsWith(`${publicRoot}${sep}`) || !existsSync(targetPath)) {
    return false;
  }

  const content = readFileSync(targetPath);
  setSecurityHeaders(res, true);
  res.writeHead(200, { "Content-Type": entry.contentType });
  res.end(content);
  return true;
}

/**
 * Serves single sealed package download by safe file name.
 */
function handlePackageDownload(
  fileName: string,
  packagesDir: string,
  res: ServerResponse
): void {
  const resolved = resolvePackagePath(fileName, packagesDir);
  if (!resolved) {
    sendJson(res, 404, {
      error: "Package not found",
      hint: "Omit any leading colon ':' in the URL. Example: /packages/US-FED-2026.taxpack.json"
    });
    return;
  }

  const content = readFileSync(resolved.targetPath, "utf8");
  setSecurityHeaders(res, false);
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Disposition": `attachment; filename="${resolved.safeName}"`
  });
  res.end(content);
}

/**
 * Enforces max request body limit on unexpected request payloads before routing.
 */
function hasOversizedBody(req: IncomingMessage, res: ServerResponse): boolean {
  const rawLength = req.headers["content-length"];
  if (rawLength !== undefined) {
    const parsedLength = Number(rawLength);
    if (!Number.isFinite(parsedLength) || parsedLength < 0 || parsedLength > MAX_REQUEST_BODY_BYTES) {
      sendJson(res, 413, { error: "Request body too large" });
      return true;
    }
  }
  return false;
}

/**
 * Main HTTP request router for the package distribution server.
 */
export function createPackageRequestHandler(packagesDir: string, publicDir: string = getDefaultPublicDir()) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const ip = req.socket?.remoteAddress ?? 'unknown';
    
    // Rate limit check
    if (checkRateLimit(ip)) {
      sendJson(res, 429, {
        error: "Too many requests. Rate limit exceeded: 100 requests per 15 minutes."
      });
      return;
    }

    try {
      setCorsHeaders(req, res);
      setSecurityHeaders(res, false);

      const method = (req.method ?? "GET").toUpperCase();
      if (method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method !== "GET" && method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD, OPTIONS");
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }

      if (hasOversizedBody(req, res)) {
        return;
      }

      const rawUrl = req.url ?? "/";
      if (rawUrl.length > MAX_URL_LENGTH) {
        sendJson(res, 414, { error: "Request URI too long" });
        return;
      }

      let pathname: string;
      try {
        const parsedUrl = new URL(rawUrl, "http://localhost");
        pathname = parsedUrl.pathname;
      } catch {
        sendJson(res, 400, { error: "Malformed request URL" });
        return;
      }

      if (handleStaticFile(pathname, publicDir, res)) {
        return;
      }

      if (pathname === "/health") {
        sendJson(res, 200, { status: "ok", service: "tax-rule-package-server" });
        return;
      }

      if (pathname === "/packages" || pathname === "/api/v1/packages") {
        const catalog = getPackageCatalog(packagesDir);
        sendJson(res, 200, { packages: catalog, count: catalog.length });
        return;
      }

      if (pathname.startsWith("/packages/")) {
        let fileName: string;
        try {
          fileName = decodeURIComponent(pathname.replace(/^\/packages\//, ""));
        } catch {
          sendJson(res, 400, { error: "Malformed package path encoding" });
          return;
        }
        if (!fileName) {
          sendJson(res, 400, { error: "Package file name is required" });
          return;
        }
        handlePackageDownload(fileName, packagesDir, res);
        return;
      }

      sendJson(res, 404, { error: "Endpoint not found" });
    } catch (err: unknown) {
      const correlationId = randomUUID();
      const errName = err instanceof Error ? err.name : "UnknownError";
      logger.error(`Unhandled package server error [correlationId=${correlationId}]: ${errName}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal server error", correlationId });
      } else {
        res.end();
      }
    }
  };
}

/**
 * Creates an HTTP server instance configured with the package request handler.
 */
export function createPackageServer(packagesDir?: string, publicDir?: string): Server {
  const dir = packagesDir ?? getDefaultPackagesDir();
  const staticDir = publicDir ?? getDefaultPublicDir();
  return createServer(createPackageRequestHandler(dir, staticDir));
}

/**
 * Starts the package server on the specified port.
 */
export function startPackageServer(options?: IPackageServerOptions): Promise<{ server: Server; port: number }> {
  const port = options?.port ?? Number(process.env.PORT || 3333);
  const dir = options?.packagesDir ?? getDefaultPackagesDir();
  const staticDir = options?.publicDir ?? getDefaultPublicDir();
  const server = createPackageServer(dir, staticDir);

  return new Promise((resolvePromise, rejectPromise) => {
    server.on("error", (err) => {
      logger.error(`Package server error: ${err.message}`);
      rejectPromise(err);
    });

    server.listen(port, () => {
      logger.info(`Tax Rule Package Server active at http://localhost:${port}`);
      logger.info(`Serving packages from: ${dir}`);
      resolvePromise({ server, port });
    });
  });
}

if (process.argv[1]?.endsWith("server.ts") || process.argv[1]?.endsWith("server.js")) {
  const requestedPort = process.argv[2] ? Number(process.argv[2]) : undefined;
  void startPackageServer({ port: requestedPort });
}

export default createPackageRequestHandler(getDefaultPackagesDir(), getDefaultPublicDir());


