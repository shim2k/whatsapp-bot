import { Router, Request, Response } from "express";
import { WhatsAppClient } from "./whatsapp-client.js";

export function createRouter(client: WhatsAppClient): Router {
  const router = Router();

  router.get("/api/status", (_req: Request, res: Response) => {
    res.json({ status: client.status });
  });

  router.get("/api/groups", async (_req: Request, res: Response) => {
    try {
      const groups = await client.getGroups();
      res.json({ groups });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post("/api/send", async (req: Request, res: Response) => {
    const { groupId, message } = req.body;

    if (!groupId || !message) {
      res.status(400).json({ error: "groupId and message are required" });
      return;
    }

    try {
      await client.sendMessage(groupId, message);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  return router;
}
