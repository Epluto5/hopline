import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig(({ mode }) => ({
  // Relative asset paths, so the build works on GitHub Pages under /<repo>/.
  base: "./",
  build: { target: "es2022", chunkSizeWarningLimit: 900, outDir: mode === "single" ? "dist-single" : "dist" },
  // `npm run build:single` packs everything into one HTML file that opens without a server.
  plugins: mode === "single" ? [viteSingleFile()] : [],
}));
