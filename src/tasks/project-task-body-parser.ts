import type { NestExpressApplication } from "@nestjs/platform-express";
import type { Request } from "express";

const submission =
  /^\/api\/v1\/(?:browser\/api\/)?projects\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/task-creations\/?$/i;

/** Register before the default parser. A 200-item draft with deadlines can
 * exceed 100 KiB even with valid field lengths, on either browser hop. */
export function configureProjectTaskBodyParser(app: NestExpressApplication) {
  app.useBodyParser("json", {
    limit: "1mb",
    type: (req) => {
      const request = req as Request;
      return (
        request.method === "POST" &&
        submission.test(request.path) &&
        request.is("application/json")
      );
    },
  });
}
