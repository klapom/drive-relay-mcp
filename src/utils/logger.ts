import pino from "pino";

const level = process.env.LOG_LEVEL ?? "info";

const base = pino({
  level,
  redact: ["*.authorization", "*.Authorization", "req.headers.authorization"],
});

export function createLogger(name: string) {
  return base.child({ module: name });
}
