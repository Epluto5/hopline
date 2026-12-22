import { createHash } from "node:crypto";
import { defineConfig, type Plugin } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

/**
 * Tells the browser what the page may do, so that even a mistake in the code can't run someone else's script or send
 * your code anywhere: it can only talk to GitHub.
 */
function contentPolicy(): Plugin {
  return {
    name: "content-policy",
    apply: "build",
    enforce: "post",
    // After the other plugin has moved the script into the page.
    generateBundle: { order: "post", handler(_, bundle) {
      const page = bundle["index.html"];
      if (page?.type !== "asset") throw new Error("There is no index.html to protect.");
      const html = String(page.source);
      // The single file has its script inside the page, so that exact script is allowed by its fingerprint.
      const inline = [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([^]*?)<\/script>/g)]
        .map(([, code]) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`);
      const policy = [
        "default-src 'none'",
        `script-src ${inline.length ? inline.join(" ") : "'self'"} 'wasm-unsafe-eval'`,
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self' data:",
        "img-src 'self' data: blob:",
        "connect-src 'self' data: https://api.github.com https://raw.githubusercontent.com",
        "base-uri 'none'",
        "form-action 'none'",
        "require-trusted-types-for 'script'",
      ].join("; ");
      const start = '<meta charset="utf-8" />';
      if (!html.includes(start)) throw new Error("There is no place for the content policy.");
      page.source = html.replace(start, () => `${start}\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`);
    } },
  };
}

export default defineConfig(({ mode }) => ({
  // Relative asset paths, so the build works on GitHub Pages under /<repo>/.
  base: "./",
  build: { target: "es2022", chunkSizeWarningLimit: 900, outDir: mode === "single" ? "dist-single" : "dist" },
  // `npm run build:single` packs everything into one HTML file that opens without a server.
  plugins: [...(mode === "single" ? [viteSingleFile()] : []), contentPolicy()],
}));
