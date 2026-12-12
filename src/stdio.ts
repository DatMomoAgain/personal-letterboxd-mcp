// Inspection mode, for MCP directories such as Glama: the same tools and skills over stdio, with no
// Letterboxd data and a throwaway taste memory, so a directory can start the server and list them.
// Not a way to use it; the real server is the Worker (src/index.ts).
//
//   node --experimental-strip-types --no-warnings src/stdio.ts
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { inMemoryStore } from "./memory.ts";
import { buildServer } from "./server.ts";

const memory = inMemoryStore();
serveStdio(() => buildServer(null, memory));
