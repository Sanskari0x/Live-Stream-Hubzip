import { createServer } from "http";
import app from "./app";
import { logger } from "./lib/logger";
import { initMediasoup } from "./lib/roomManager";
import { initSocketServer } from "./lib/socketServer";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const httpServer = createServer(app);

// Initialize Socket.IO
initSocketServer(httpServer);

// Initialize mediasoup
initMediasoup()
  .then(() => {
    httpServer.listen(port, (err?: Error) => {
      if (err) {
        logger.error({ err }, "Error listening on port");
        process.exit(1);
      }
      logger.info({ port }, "Server listening");
    });
  })
  .catch((err) => {
    logger.error({ err }, "Failed to initialize mediasoup");
    process.exit(1);
  });
