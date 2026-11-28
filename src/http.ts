import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export const httpError = (
  status: ContentfulStatusCode,
  message: string,
): HTTPException => new HTTPException(status, { message });

async function readStreamText(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  onOverflow: "throw" | "truncate",
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let remaining = maxBytes;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value.byteLength > remaining) {
        if (onOverflow === "throw") {
          throw httpError(413, "Request body too large");
        }
        text += decoder.decode(value.subarray(0, remaining), { stream: true });

        break;
      }
      text += decoder.decode(value, { stream: true });
      remaining -= value.byteLength;
      if (onOverflow === "truncate" && remaining === 0) {
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  return text + decoder.decode();
}

export async function readJson<T = unknown>(
  c: Context,
  maxBytes?: number,
): Promise<T> {
  if (maxBytes === undefined) {
    try {
      return await c.req.json<T>();
    } catch {
      throw httpError(400, "Invalid JSON body");
    }
  }
  const contentLength = Number(c.req.header("Content-Length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw httpError(413, "Request body too large");
  }
  if (!c.req.raw.body) {
    throw httpError(400, "Invalid JSON body");
  }
  const raw = await readStreamText(c.req.raw.body, maxBytes, "throw");
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw httpError(400, "Invalid JSON body");
  }
}

export function extractBearerHeader(header: string | null): string | null {
  if (!header?.startsWith("Bearer ")) {
    return null;
  }

  return header.slice(7).trim() || null;
}

export const extractBearer = (c: Context): string | null =>
  extractBearerHeader(c.req.header("Authorization") ?? null);

export async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    return "";
  }

  return readStreamText(response.body, maxBytes, "truncate");
}

export async function readOptionalText(
  c: Context,
  maxBytes: number,
): Promise<string | null> {
  if (c.req.method === "GET" || c.req.method === "HEAD" || !c.req.raw.body) {
    return null;
  }

  return (
    (await readStreamText(c.req.raw.body, maxBytes, "truncate")).trim() || null
  );
}

export async function readOptionalJson<T = unknown>(
  c: Context,
  maxBytes: number,
): Promise<T | null> {
  const raw = await readOptionalText(c, maxBytes);
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw httpError(400, "Invalid JSON body");
  }
}
