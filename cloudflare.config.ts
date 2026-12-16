import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    "name": "palm-reader",
    "compatibilityDate": "2026-10-23",
    "domains": ["palm-reader.indigo.foo"],
    "observability": {
      "enabled": true
    }
  }
});
