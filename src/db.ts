import { PrismaClient } from "@prisma/client";

/**
 * Single Prisma client for the process.
 *
 * Cached on globalThis so `tsx watch` hot reloads don't open a new
 * connection pool on every file change — SQLite in particular will start
 * throwing "database is locked" once a few stale clients pile up.
 */
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
