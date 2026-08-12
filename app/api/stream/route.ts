import { NextRequest } from "next/server";
import { bus } from "@/lib/events";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const siteId = req.nextUrl.searchParams.get("site_id");

  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      const send = (data: any) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
      };

      send({ kind: "connected" });

      const listener = ({ kind, payload }: { kind: string; payload: any }) => {
        if (siteId && payload.site_id !== siteId) return;
        send({ kind, payload });
      };
      bus.on("update", listener);

      // keep the connection alive through proxies/load balancers
      const heartbeat = setInterval(() => {
        controller.enqueue(encoder.encode(": heartbeat\n\n"));
      }, 25_000);

      const close = () => {
        clearInterval(heartbeat);
        bus.off("update", listener);
        try {
          controller.close();
        } catch {}
      };

      req.signal.addEventListener("abort", close);
    }
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*"
    }
  });
}
