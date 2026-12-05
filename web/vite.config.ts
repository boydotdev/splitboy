import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import fs from "fs";
import path from "path";

const appRelease = JSON.parse(
  fs.readFileSync(new URL("./release/macos.json", import.meta.url), "utf8"),
);

function appLandingRoute(): Plugin {
  const rewrite = (req: { url?: string }, _res: unknown, next: () => void) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/app" || url.pathname === "/app/")
      req.url = "/app/index.html" + url.search;
    next();
  };
  return {
    name: "splitboy-app-route",
    configureServer(server) {
      server.middlewares.use(rewrite);
    },
    configurePreviewServer(server) {
      server.middlewares.use(rewrite);
    },
  };
}

const buildTime = new Date().toLocaleString("en-US", {
  timeZone: "America/Los_Angeles",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

/**
 * Serve ORT WASM glue (.mjs) files from node_modules in dev.
 *
 * ORT dynamically imports these via the URL set in `ort.env.wasm.wasmPaths`.
 * They used to live in public/, but Vite 6 errors when public files are
 * imported from source code. The .wasm binaries stay in public/ (loaded
 * via fetch(), not import()).
 */
function ortWasmGluePlugin(): Plugin {
  return {
    name: "ort-wasm-glue",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const match = req.url?.match(/^\/(ort-wasm-simd-threaded\..+\.mjs)/);
        if (match?.[1]) {
          const filePath = path.resolve(
            "node_modules/onnxruntime-web/dist",
            match[1],
          );
          if (fs.existsSync(filePath)) {
            res.setHeader("Content-Type", "application/javascript");
            res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
            res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
            fs.createReadStream(filePath).pipe(res);
            return;
          }
        }
        next();
      });
    },
  };
}

/** Match production's origin-isolation policy while keeping the migration
 * source/receiver opener relationship intact in local browser tests. */
function originIsolationHeadersPlugin(): Plugin {
  return {
    name: "splitboy-origin-isolation-headers",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const hostname = req.headers.host?.split(":")[0] ?? "";
        const nativeShell =
          new URL(req.url ?? "/", "http://localhost").searchParams.get(
            "native",
          ) === "1";
        const purchasePage = /^\/app(?:\/|\?|$)/.test(req.url ?? "");
        const migrationBridge =
          (hostname === "app.splitboy.localhost" && !nativeShell) ||
          req.url?.startsWith("/origin-migration/");
        res.setHeader(
          "Cross-Origin-Opener-Policy",
          purchasePage
            ? "same-origin-allow-popups"
            : migrationBridge
              ? "unsafe-none"
              : "same-origin",
        );
        res.setHeader(
          "Cross-Origin-Embedder-Policy",
          purchasePage || migrationBridge ? "unsafe-none" : "require-corp",
        );
        next();
      });
    },
  };
}

export default defineConfig({
  define: {
    __BUILD_TIME__: JSON.stringify(buildTime),
  },
  plugins: [
    appLandingRoute(),
    originIsolationHeadersPlugin(),
    ortWasmGluePlugin(),
    react(),
    {
      name: "splitboy-mac-release",
      transformIndexHtml(html) {
        return html.replaceAll("%APP_VERSION%", appRelease.version);
      },
    },
  ],
  server: {
    proxy: {
      "/api": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
      "/share": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
    },
  },
  optimizeDeps: {
    // Transformers.js remains worker-only; pre-bundling it would pull its
    // separate ORT runtime into Splitboy's main-thread dependency graph.
    exclude: ["onnxruntime-web", "@huggingface/transformers"],
  },
  worker: {
    format: "es",
  },
  build: {
    target: "es2020",
    rollupOptions: {
      input: {
        // Absolute /app/index.html collides with the /app page when Docker's
        // project root is /app. Relative entries keep the two HTML files distinct.
        web: "./index.html",
        app: "./app/index.html",
      },
    },
  },
});
