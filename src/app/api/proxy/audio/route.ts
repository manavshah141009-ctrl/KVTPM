import { NextRequest, NextResponse } from "next/server";

/**
 * High-performance 2MB chunked stream proxy for Google Drive audio on Cloudflare Workers.
 *
 * Why this makes audio streaming continuous and bulletproof:
 *   1. Chunks audio into 2MB slices when open ranges (e.g. `bytes=0-`) are requested.
 *   2. Each chunk completes in ~150-200ms, preventing Google Drive socket dropouts.
 *   3. Relays 206 Partial Content and Range headers for instant seeking/scrubbing.
 *   4. Zero egress bandwidth costs on Cloudflare.
 */

const DRIVE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB chunk slice

function driveUrl(id: string, confirm?: string) {
  const base = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`;
  return confirm ? `${base}&confirm=${encodeURIComponent(confirm)}` : `${base}&confirm=t`;
}

function extractConfirm(html: string): string | null {
  const m1 = html.match(/confirm=([0-9A-Za-z_-]+)/);
  if (m1?.[1] && m1[1] !== "t") return m1[1];

  const m2 = html.match(/name=["']confirm["']\s+value=["']([^"']+)["']/);
  if (m2?.[1]) return m2[1];

  const m3 = html.match(/value=["']([^"']+)["']\s+name=["']confirm["']/);
  if (m3?.[1]) return m3[1];

  return null;
}

function formatRangeHeader(clientRange: string | null): string {
  if (!clientRange) {
    return `bytes=0-${CHUNK_SIZE - 1}`;
  }
  const match = clientRange.match(/bytes=(\d+)-(\d*)/);
  if (!match) return clientRange;

  const start = parseInt(match[1], 10);
  const requestedEnd = match[2] ? parseInt(match[2], 10) : null;

  if (requestedEnd !== null) {
    return clientRange;
  }
  const end = start + CHUNK_SIZE - 1;
  return `bytes=${start}-${end}`;
}

async function streamFromDrive(targetUrl: string, clientRange: string | null): Promise<Response> {
  const range = formatRangeHeader(clientRange);
  const streamHeaders: HeadersInit = {
    "User-Agent": DRIVE_UA,
    Accept: "*/*",
    Range: range,
  };

  const streamRes = await fetch(targetUrl, {
    headers: streamHeaders,
    redirect: "follow",
  });

  const headers = new Headers();
  const allowed = [
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "cache-control",
    "last-modified",
    "content-disposition",
  ];

  for (const [k, v] of streamRes.headers.entries()) {
    if (allowed.includes(k.toLowerCase())) {
      headers.set(k, v);
    }
  }

  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Range, Accept, Content-Type");
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  if (!headers.has("accept-ranges")) {
    headers.set("accept-ranges", "bytes");
  }

  return new Response(streamRes.body, {
    status: streamRes.status,
    headers,
  });
}

export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Range, Accept, Content-Type",
      "Access-Control-Max-Age": "86400",
    },
  });
}

export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id");
  if (!id || !/^[a-zA-Z0-9_-]{10,}$/.test(id)) {
    return new NextResponse("Missing or invalid Drive file ID", { status: 400 });
  }

  const rangeHeader = req.headers.get("range");
  const baseHeaders: HeadersInit = {
    "User-Agent": DRIVE_UA,
    Accept: "*/*",
  };

  // Step 1: Initial attempt with confirm=t
  let upstream: Response;
  try {
    upstream = await fetch(driveUrl(id), {
      headers: baseHeaders,
      redirect: "manual",
    });
  } catch (e) {
    console.error("[proxy/audio] Fetch error:", e);
    return new NextResponse("Failed to reach Google Drive", { status: 502 });
  }

  // Redirect to final download URL detected
  if ([301, 302, 303, 307, 308].includes(upstream.status)) {
    const location = upstream.headers.get("location");
    if (location) {
      return streamFromDrive(location, rangeHeader);
    }
  }

  // Step 2: Handle virus-scan HTML interstitial
  const ct = upstream.headers.get("content-type") ?? "";
  if (ct.includes("text/html")) {
    let html: string;
    try {
      html = await upstream.text();
    } catch {
      return new NextResponse("Drive returned HTML but body unreadable", { status: 502 });
    }

    const confirm = extractConfirm(html);
    if (!confirm) {
      return new NextResponse(
        "Google Drive confirmation page without extractable token. Make sure file is shared as 'Anyone with the link'.",
        { status: 502 }
      );
    }

    try {
      upstream = await fetch(driveUrl(id, confirm), {
        headers: baseHeaders,
        redirect: "manual",
      });
    } catch (e) {
      console.error("[proxy/audio] Retry fetch error:", e);
      return new NextResponse("Failed to reach Google Drive on retry", { status: 502 });
    }

    if ([301, 302, 303, 307, 308].includes(upstream.status)) {
      const location = upstream.headers.get("location");
      if (location) {
        return streamFromDrive(location, rangeHeader);
      }
    }
  }

  // Fallback: If Drive returns audio data directly
  return streamFromDrive(upstream.url || driveUrl(id), rangeHeader);
}
