import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import multer = require("multer");
import { defer, lastValueFrom } from "rxjs";
import {
  attachmentSizeError,
  receiveAttachment,
  SESSION_ATTACHMENT_BYTES,
  SESSION_ATTACHMENT_COUNT,
  withAttachmentTemp,
} from "./session-attachments";

export const multipartSessionInput =
  "To attach files, send multipart/form-data with one input field containing the same JSON request and up to ten files in repeated files fields (512 MiB total). Files are saved together under the session working directory.";

@Injectable()
export class SessionAttachmentInterceptor implements NestInterceptor {
  protected readonly limits: {
    count: number;
    total: number;
    perFile?: number;
    sizeError: () => PayloadTooLargeException;
  } = {
    count: SESSION_ATTACHMENT_COUNT,
    total: SESSION_ATTACHMENT_BYTES,
    sizeError: attachmentSizeError,
  };

  intercept(context: ExecutionContext, next: CallHandler) {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    if (!req.is("multipart/form-data")) return next.handle();

    return defer(() =>
      withAttachmentTemp(async (directory) => {
        const { count, total, perFile, sizeError } = this.limits;
        let bytes = 0;
        const pending: Promise<void>[] = [];
        const upload = multer({
          defParamCharset: "utf8",
          limits: {
            fields: 1,
            fieldSize: 64 * 1024,
            files: count,
            parts: count + 2,
          },
          storage: {
            _handleFile(_req, file, callback) {
              let fileBytes = 0;
              pending.push(
                receiveAttachment(
                  directory,
                  file.originalname,
                  file.stream,
                  (size) => {
                    bytes += size;
                    fileBytes += size;
                    if (bytes > total || (perFile && fileBytes > perFile))
                      throw sizeError();
                  },
                ).then(
                  (staged) => callback(null, staged),
                  (error: unknown) => callback(error),
                ),
              );
            },
            _removeFile(_req, _file, callback) {
              // The private directory is removed after all streams close.
              callback(null);
            },
          },
        }).array("files", count);

        try {
          await new Promise<void>((resolve, reject) => {
            upload(req, http.getResponse<Response>(), (error: unknown) =>
              error ? reject(error) : resolve(),
            );
          });
        } catch (error) {
          if (error instanceof HttpException) throw error;
          if ((error as NodeJS.ErrnoException)?.code?.startsWith("E"))
            throw new ServiceUnavailableException(
              "Could not receive attachments",
            );
          throw new BadRequestException("Invalid multipart input");
        } finally {
          await Promise.allSettled(pending);
        }

        const input = multipartInput(req.body);
        if (!Array.isArray(req.files) || !req.files.length)
          throw new BadRequestException("Include at least one file");
        req.body = input;
        return lastValueFrom(next.handle());
      }),
    );
  }
}

function multipartInput(body: unknown): Record<string, unknown> {
  try {
    if (!body || typeof body !== "object" || Object.keys(body).length !== 1)
      throw new Error();
    const input = (body as Record<string, unknown>).input;
    if (typeof input !== "string") throw new Error();
    const parsed: unknown = JSON.parse(input);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new BadRequestException("Include a JSON object in the input field");
  }
}
