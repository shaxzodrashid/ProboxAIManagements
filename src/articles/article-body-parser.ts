import type { NestExpressApplication } from "@nestjs/platform-express";
import type { Request } from "express";
import { MAX_ARTICLE_TEXT_LENGTH } from "./article-forest";

const uuid =
  "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const base = `^/api/v1/(?:browser/api/)?projects/${uuid}/article-drafts`;
const create = new RegExp(`${base}/?$`, "i");
const edit = new RegExp(`${base}/${uuid}/?$`, "i");

export function configureArticleBodyParser(app: NestExpressApplication) {
  app.useBodyParser("json", {
    // A JSON escape can occupy six bytes per UTF-16 unit. Allow room for
    // the title, IDs and envelope on both hops of a browser draft save.
    limit: MAX_ARTICLE_TEXT_LENGTH * 6 + 4096,
    type: (req) => {
      const request = req as Request;
      return (
        ((request.method === "POST" && create.test(request.path)) ||
          (request.method === "PUT" && edit.test(request.path))) &&
        request.is("application/json")
      );
    },
  });
  // Nest skips automatic JSON registration when a custom parser exists.
  // All other routes must still parse JSON with the default size limit.
  app.useBodyParser("json");
}
