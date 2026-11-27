/**
 * Fetch-compatible clients for the calls this plugin makes itself, framed like
 * the native Antigravity clients. Bun's fetch sorts header names and adds
 * `Accept` and `Connection`; node:https sends headers exactly as given. They
 * take plain-object headers and string or URLSearchParams bodies, and buffer
 * the (decompressed) response.
 */

import https from "node:https";
import zlib from "node:zlib";

type ResponseHeaders = Record<string, string | string[] | number | undefined>;

function toResponse(status: number, headers: ResponseHeaders, chunks: Buffer[]): Response {
  const raw = Buffer.concat(chunks);
  const encoding = headers["content-encoding"];
  const body =
    encoding === "gzip"
      ? zlib.gunzipSync(raw)
      : encoding === "deflate"
        ? zlib.inflateSync(raw)
        : encoding === "br"
          ? zlib.brotliDecompressSync(raw)
          : raw;
  const out = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (name === "content-encoding" || name === "content-length" || value === undefined) continue;
    for (const entry of [value].flat()) out.append(name, String(entry));
  }
  return new Response(body, { status, headers: out });
}

// Responses decode in `then`, so a decoding error rejects the fetch.
function http1(url: string, init: RequestInit, body: string | undefined, headers: Record<string, string>): Promise<Response> {
  return new Promise<Parameters<typeof toResponse>>((resolve, reject) => {
    const request = https.request(url, { method: init.method ?? "GET", headers, signal: init.signal ?? undefined }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve([response.statusCode!, response.headers, chunks]));
      response.on("error", reject);
    });
    // Without an explicit Connection header, send none (the Go client's framing).
    if (!("Connection" in headers)) request.removeHeader("Connection");
    request.on("error", reject);
    request.end(body);
  }).then((raw) => toResponse(...raw));
}

/**
 * The language server's Go HTTP/1.1 client: Host, User-Agent, Content-Length,
 * then the remaining headers in the given order, and no Connection header.
 */
export const goFetch = ((url: string, init: RequestInit = {}) => {
  const { "User-Agent": userAgent, ...rest } = init.headers as Record<string, string>;
  const body = init.body == null ? undefined : String(init.body);
  return http1(url, init, body, {
    Host: new URL(url).host,
    "User-Agent": userAgent!,
    ...(body === undefined ? {} : { "Content-Length": String(Buffer.byteLength(body)) }),
    ...rest,
  });
}) as typeof fetch;

/**
 * The IDE's Node client (google-api-nodejs-client over gaxios): lowercase
 * header names sorted with `accept` and `content-length`, then Host and
 * `Connection: close`.
 */
export const nodeFetch = ((url: string, init: RequestInit = {}) => {
  const body = init.body == null ? undefined : String(init.body);
  const headers: Record<string, string> = { accept: "*/*" };
  for (const [name, value] of Object.entries(init.headers as Record<string, string>)) headers[name.toLowerCase()] = value;
  if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
  const sorted = Object.entries(headers).sort(([a], [b]) => (a < b ? -1 : 1));
  return http1(url, init, body, { ...Object.fromEntries(sorted), Host: new URL(url).host, Connection: "close" });
}) as typeof fetch;
