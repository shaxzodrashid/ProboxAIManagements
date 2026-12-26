import { All, Body, Controller } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { randomUUID } from "node:crypto";
import { configureArticleBodyParser } from "../src/articles/article-body-parser";

@Controller()
class EchoLengthController {
  @All("{*path}")
  read(@Body() body: { text: string }) {
    return { length: body.text.length };
  }
}

it("enlarges only draft create and edit JSON on both browser and direct routes", async () => {
  const module = await Test.createTestingModule({
    controllers: [EchoLengthController],
  }).compile();
  const app = module.createNestApplication<NestExpressApplication>({
    logger: false,
  });
  configureArticleBodyParser(app);
  try {
    await app.listen(0, "127.0.0.1");
    const origin = await app.getUrl();
    const id = randomUUID();
    const send = (method: string, path: string, text = "🚀".repeat(40_000)) =>
      fetch(origin + path, {
        method,
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ text }),
      });
    for (const prefix of ["/api/v1", "/api/v1/browser/api"]) {
      const path = prefix + "/projects/" + id + "/article-drafts";
      expect(await (await send("POST", path)).json()).toEqual({
        length: 80_000,
      });
      expect(await (await send("PUT", path + "/" + id)).json()).toEqual({
        length: 80_000,
      });
      expect((await send("PUT", path)).status).toBe(413);
      expect((await send("POST", path + "/extra")).status).toBe(413);
      expect((await send("POST", prefix + "/other")).status).toBe(413);
      expect(
        await (await send("POST", prefix + "/other", "small")).json(),
      ).toEqual({ length: 5 });
    }
  } finally {
    await app.close();
  }
});
