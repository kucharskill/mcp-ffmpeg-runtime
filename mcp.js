import {
  Server,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import {
  serveStdio,
  StdioServerTransport,
} from "@modelcontextprotocol/server/stdio";
import { getToolManifest, executeTool } from "./modules/tools.js";

const { protocol, serverInfo, ...catalog } = await getToolManifest();
let era;
class LocalTransport extends StdioServerTransport {
  async start() {
    const dispatch = this.onmessage;
    this.onmessage = (message, extra) => {
      const modern =
        message.params?._meta &&
        Object.hasOwn(message.params._meta, PROTOCOL_VERSION_META_KEY);
      if (
        era !== "modern" &&
        !modern &&
        message.jsonrpc === "2.0" &&
        message.method === "ping" &&
        (typeof message.id === "string" || typeof message.id === "number")
      ) {
        this.send({ jsonrpc: "2.0", id: message.id, result: {} }).catch(
          (error) => this.onerror?.(error),
        );
        return;
      }
      dispatch?.(message, extra);
    };
    return super.start();
  }
}

function createServer(context) {
  era = context.era;
  const server = new Server(serverInfo, {
    instructions: serverInfo.description,
    capabilities: { tools: {} },
  });
  server.setRequestHandler("tools/list", async () => catalog);
  server.setRequestHandler("tools/call", async ({ params }, context) => {
    try {
      return await executeTool(
        params.name,
        params.arguments ?? {},
        { signal: context?.mcpReq.signal },
      );
    } catch (error) {
      return {
        isError: true,
        content: [
          { type: "text", text: JSON.stringify({ message: error.message }) },
        ],
      };
    }
  });
  return server;
}

const handle = serveStdio(createServer, { transport: new LocalTransport() });
const stop = () => handle.close().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
