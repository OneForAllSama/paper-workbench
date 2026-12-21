export function createEventHub({ maxClients = 32, heartbeatMs = 25000 } = {}) {
  const clients = new Set();
  let revision = 0;

  function attach(_request, response) {
    if (clients.size >= maxClients) {
      const oldest = clients.values().next().value;
      if (oldest) oldest.close();
    }
    response.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders();
    const heartbeat = setInterval(() => {
      if (!response.writableEnded && !response.destroyed) {
        response.write(": heartbeat\n\n");
      }
    }, heartbeatMs);
    heartbeat.unref();
    const client = {
      response,
      close() {
        clearInterval(heartbeat);
        clients.delete(client);
        if (!response.writableEnded && !response.destroyed) {
          response.end();
        }
      },
    };
    clients.add(client);
    response.on("close", () => {
      clearInterval(heartbeat);
      clients.delete(client);
    });
    if (!response.writableEnded && !response.destroyed) {
      response.write(`data: ${JSON.stringify({ type: "connected", revision })}\n\n`);
    }
  }

  function publish(detail = {}) {
    revision += 1;
    const payload = `data: ${JSON.stringify({ type: "change", revision, ...detail })}\n\n`;
    for (const client of [...clients]) {
      const { response } = client;
      if (response.writableEnded || response.destroyed) {
        client.close();
        continue;
      }
      try {
        response.write(payload);
      } catch {
        client.close();
      }
    }
    return revision;
  }

  function close() {
    for (const client of [...clients]) client.close();
  }

  return {
    attach,
    publish,
    close,
    get revision() {
      return revision;
    },
    get size() {
      return clients.size;
    },
  };
}
