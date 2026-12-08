import { DurableObject } from "cloudflare:workers";
import { handleMcp } from "./mcp.ts";
import { Store } from "./store.ts";

interface Env {
  SKILLS: DurableObjectNamespace<PersonalSkills>;
  SKILL_LIBRARY_TOKEN?: string;
}

export class PersonalSkills extends DurableObject<Env> {
  private readonly skills: Store;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.skills = new Store(ctx.storage);
  }

  fetch(request: Request) {
    return handleMcp(request, this.skills);
  }
}

function authorised(header: string | null, secret: string): boolean {
  const supplied = /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(header ?? "")?.[1];
  if (!supplied || supplied.length !== secret.length) return false;
  const encoder = new TextEncoder();
  return crypto.subtle.timingSafeEqual(
    encoder.encode(supplied),
    encoder.encode(secret),
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp")
      return new Response("Not found", { status: 404 });
    const origin = request.headers.get("Origin");
    if (origin !== null && origin !== url.origin)
      return new Response("Origin refused", { status: 403 });
    if (
      !env.SKILL_LIBRARY_TOKEN ||
      !/^[A-Za-z0-9._~-]{32,256}$/.test(env.SKILL_LIBRARY_TOKEN)
    ) {
      return new Response("Owner token is not configured", { status: 503 });
    }
    if (
      !authorised(request.headers.get("Authorization"), env.SKILL_LIBRARY_TOKEN)
    ) {
      return new Response("An owner token is required", {
        status: 401,
        headers: {
          "WWW-Authenticate": 'Bearer realm="my-skill-library"',
          "Cache-Control": "no-store",
        },
      });
    }
    return env.SKILLS.getByName("owner").fetch(request);
  },
} satisfies ExportedHandler<Env>;
