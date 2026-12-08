import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { lookoutBuild } from "../agent-board-preview/buildInfo.mjs";

export default defineConfig({
  plugins: [react()],
  define: { __LOOKOUT_BUILD__: JSON.stringify(lookoutBuild() ?? "") },
  server: {
    port: 5173,
    host: "127.0.0.1",
    proxy: { "/api": { target: "http://127.0.0.1:4780", changeOrigin: false } },
  },
});
