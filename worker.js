import { httpServerHandler } from "cloudflare:node";
import "./server.js";
import envBridge from "./services/env-bridge.cjs";

// server.js calls app.listen(3000) synchronously at module load on Workers.
// Cloudflare Worker env bindings (including secrets from wrangler secret put)
// are copied to the env bridge on every request so Express can read them.
const appHandler = httpServerHandler({ port: 3000 });

export default {
  async fetch(request, env, ctx) {
    try {
      // Bind Cloudflare Worker environment variables (incl. secrets) to the bridge
      if (env) {
        // Expose D1 binding globally so database.js (CJS require) can access it
        // regardless of ESM/CJS module boundary on Cloudflare Workers.
        if (typeof globalThis.__prmoviesEnv !== 'object') globalThis.__prmoviesEnv = {};
        for (const key of Object.keys(env)) {
          try {
            const val = env[key];
            envBridge[key] = val;
            globalThis.__prmoviesEnv[key] = val;
            if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
              process.env[key] = String(val);
            }
          } catch (e) {
            // skip non-bindable values
          }
        }
      }
      return await appHandler.fetch(request);
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }
};
