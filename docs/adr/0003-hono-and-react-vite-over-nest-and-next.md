# Hono + React/Vite instead of NestJS + Next.js

NestJS and Next.js were considered because of their popularity and structure. NestJS assumes a long-running Node server (Express/Fastify, decorators, `reflect-metadata`) and has no documented support on Cloudflare Workers; using it would mean leaving the always-free Cloudflare setup (ADR 0001) for a free Node host that either sleeps or must be self-administered. Next.js can run on Workers through the OpenNext adapter, but its strengths (server rendering, SEO) bring nothing to a private, login-only PWA, and the adapter is an extra moving part.

We use Hono on Workers for the API and bot webhook, and a React single-page app built with Vite (with `vite-plugin-pwa`) for the client. The backend keeps a Nest-like layered layout (routes → services → repositories) without a DI container.
