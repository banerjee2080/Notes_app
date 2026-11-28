import express from "express";
import cookieParser from "cookie-parser";
import mongoose from "mongoose";
import notesRoutes from "./src/routes/notes.routes.js";
import authRoutes from "./src/routes/auth.routes.js";
import otpRoutes from "./src/routes/otp.routes.js";
import vaultRoutes from "./src/routes/vault.routes.js";
import { connectdb } from "./src/config/db.js";
import rateLimiter from "./src/middleware/ratelimiter.middleware.js";
import dotenv from "dotenv";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import { isProduction, isServerless } from "./src/lib/env.js";

dotenv.config();

// On a serverless runtime a single stray async error tears down the whole
// function and turns every route into FUNCTION_INVOCATION_FAILED. Log it
// loudly and keep serving instead.
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});
process.on("uncaughtException", (error) => {
  console.error("Uncaught exception:", error);
});

const app = express();
app.set("trust proxy", 1);

app.use(express.json({ limit: "100mb" }));
app.use(express.urlencoded({ limit: "100mb", extended: true }));
app.use(cookieParser());

// Content Security Policy for the app shell. Mirrors the vercel.json header
// so a self-hosted run (where Express serves frontend/dist itself) gets the
// same protection as the Vercel deployment.
//
// 'unsafe-inline' is required for style-src only: Tailwind v4, the TinyMCE
// content_style block, and DOMPurify-allowed style="" attributes all need it.
// Inline styles cannot execute JS; inline SCRIPTS are what matter, and
// script-src does not allow them.
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' https://accounts.google.com https://apis.google.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://res.cloudinary.com https://lh3.googleusercontent.com",
  "font-src 'self' data:",
  "connect-src 'self' https://accounts.google.com https://api.cloudinary.com",
  "frame-src 'self' https://accounts.google.com",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

// The isolated code-runner page: no Google scripts, may only be framed by
// the app itself, and needs WebAssembly + blob: Workers.
const RUNNER_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");

// Headers that are safe on every response, document or JSON.
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

// Vercel's `headers` block in vercel.json applies to static assets, not to
// @vercel/node function responses, so the API sets its own. API responses are
// JSON and are never rendered as a document - but a browser that sniffs one
// into HTML would execute it, so lock them all the way down. This must stay
// scoped to /api: Express also serves frontend/dist below, and a blanket
// default-src 'none' would break the app shell.
app.use("/api", (req, res, next) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; frame-ancestors 'none'",
  );
  next();
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

if (!isProduction) {
  app.use(
    cors({
      origin: "http://localhost:5173",
      credentials: true,
    }),
  );
}

const PORT = process.env.PORT || 5001;

const MONGO_STATES = [
  "disconnected",
  "connected",
  "connecting",
  "disconnecting",
];

// Reports whether the deployment is configured correctly. Only presence
// booleans are exposed here, never the values themselves.
app.get("/api/health", (req, res) => {
  const required = [
    "MONGO_DB_URI",
    "JWT_SECRET",
    "OTP_TOKEN_SECRET",
    "UPSTASH_REDIS_REST_URL",
    "UPSTASH_REDIS_REST_TOKEN",
    "GOOGLE_CLIENT_ID",
    "RESEND_API_KEY",
    "CLOUDINARY_CLOUD_NAME",
    "COLLAB_TOKEN_SECRET",
  ];

  const env = {};
  for (const key of required) env[key] = Boolean(process.env[key]);

  res.status(200).json({
    ok: true,
    node: process.version,
    isProduction,
    isServerless,
    mongo: MONGO_STATES[mongoose.connection.readyState] ?? "unknown",
    env,
  });
});

// Every route below needs the database, and on a cold start the connection
// does not exist yet. Awaiting it here avoids Mongoose buffering timeouts and
// turns an unreachable database into a clear 503 instead of a crash.
// Scoped to /api so static files (JS, fonts, TinyMCE) never wait on MongoDB.
app.use("/api", async (req, res, next) => {
  try {
    await connectdb();
    next();
  } catch (error) {
    console.error("Database unavailable:", error);
    res.status(503).json({ message: "Database unavailable" });
  }
});

// Only API calls count toward the limit. Mounted globally, every JS chunk,
// font and service-worker precache request used up the 100/min budget.
app.use("/api", rateLimiter);
app.use("/api/notes", notesRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/otp", otpRoutes);
app.use("/api/vault", vaultRoutes);

// Serve the static files from the React frontend build. On Vercel the
// platform serves frontend/dist itself; on any other host (local dev, Docker)
// Express does it.
if (!isServerless) {
  // Report-Only first: load every page, check the console for violations,
  // then rename this header to Content-Security-Policy to enforce.
  app.use((req, res, next) => {
    res.setHeader("Content-Security-Policy-Report-Only", PAGE_CSP);
    next();
  });

  // The code runner page (frontend/runner.html) compiles code with
  // WebAssembly toolchains that need SharedArrayBuffer, so it - and only
  // it - is cross-origin isolated. Mirrors the runner rules in vercel.json.
  app.use((req, res, next) => {
    if (req.path === "/runner.html") {
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
      res.setHeader("Document-Isolation-Policy", "isolate-and-require-corp");
      res.setHeader("X-Frame-Options", "SAMEORIGIN"); // the app embeds it in a hidden iframe
      res.setHeader("Content-Security-Policy-Report-Only", RUNNER_CSP);
    } else if (req.path.startsWith("/assets/") || req.path.startsWith("/toolchains/")) {
      // Resources an isolated page (and its Workers) may load.
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    }
    next();
  });

  app.use(express.static(path.join(__dirname, "../frontend/dist")));

  app.get(/(.*)/, (req, res) => {
    res.sendFile(path.join(__dirname, "../frontend/dist", "index.html"));
  });
}

// Anything a route throws lands here as JSON rather than killing the process.
app.use((error, req, res, next) => {
  console.error("Unhandled request error:", error);
  if (res.headersSent) return next(error);
  res.status(500).json({ message: "Internal server error" });
});

// Binding a port inside a serverless function crashes it, so this is only for
// long-lived servers. Trash cleanup needs no scheduler here: a TTL index on the
// Note model (see note.model.js) makes MongoDB purge old trashed notes itself.
if (!isServerless) {
  connectdb().catch((error) => {
    console.error("Initial database connection failed:", error);
  });

  app.listen(PORT, "0.0.0.0", () => {
    console.log("App listening on PORT:", PORT);
  });
}

export default app;
