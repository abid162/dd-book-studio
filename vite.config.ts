import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { netlifyFunctions } from "./scripts/vite-functions-plugin";

export default defineConfig(({ command }) => ({
  // LOCAL_FUNCTIONS=1 serves netlify/functions inside Vite (fallback when the Netlify CLI is unavailable)
  plugins: [react(), tailwindcss(), ...(command === "serve" && process.env.LOCAL_FUNCTIONS ? [netlifyFunctions()] : [])],
  build: { outDir: "dist", sourcemap: false },
}));
