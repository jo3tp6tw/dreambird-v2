import { serve } from "@hono/node-server";
import { composeApp } from "./config/compose";
import { parseEnv } from "./config/env";

const env = parseEnv(process.env);
const app = await composeApp(env);

const server = serve({ fetch: app.fetch, port: env.PORT, hostname: env.HOST }, (info) => {
  console.log(`API 啟動：http://${info.address}:${info.port}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
