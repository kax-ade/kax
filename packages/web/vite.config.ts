import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `dist/`, not `../dist/web`. This package used to write into `packages/relay/dist/web` because
// the Node relay served the bundle itself through @fastify/static, so the output had to land
// inside the package that served it. Nothing serves static files any more -- neither Go binary
// does, deliberately -- so the bundle is a deployment artifact the gateway mounts, and it belongs
// beside its own source.
export default defineConfig({ plugins: [react()], build: { outDir: "dist", emptyOutDir: true } });
