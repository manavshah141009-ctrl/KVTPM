import { NextResponse } from "next/server";
import { extractGoogleDriveFileId } from "@/lib/media-url";

/**
 * Proxies Google Drive files so native clients (Expo AV / Mobile) can play them with Range support.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const idParam = url.searchParams.get("id");
  const urlParam = url.searchParams.get("url");

  const id = idParam || (urlParam ? extractGoogleDriveFileId(urlParam) : null);
  if (!id) {
    return NextResponse.json({ error: "Provide ?id=FILE_ID or ?url= encoded Drive link" }, { status: 400 });
  }

  const rangeHeader = req.headers.get("range");
  const driveHeaders: HeadersInit = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    Accept: "*/*",
  };
  if (rangeHeader) driveHeaders["Range"] = rangeHeader;

  const initial = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`;
  let res = await fetch(initial, { redirect: "follow", headers: driveHeaders });

  const ct = res.headers.get("content-type") || "";
  if (ct.includes("text/html")) {
    const html = await res.text();
    const confirm =
      html.match(/confirm=([0-9A-Za-z_-]+)/)?.[1] ||
      html.match(/name="confirm"\s+value="([^"]+)"/)?.[1];
    if (confirm) {
      res = await fetch(
        `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}&confirm=${encodeURIComponent(confirm)}`,
        { redirect: "follow", headers: driveHeaders }
      );
    }
  }

  const outCt = res.headers.get("content-type") || "";
  if (!res.ok || outCt.includes("text/html")) {
    return NextResponse.json(
      { error: "Could not stream this Drive file. Ensure sharing is Anyone with the link." },
      { status: 502 }
    );
  }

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
  for (const [k, v] of res.headers.entries()) {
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

  return new Response(res.body, {
    status: res.status,
    headers,
  });
}
