const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const turnUpload = new RegExp(
  `^sessions/${uuid}/turns(?:/${uuid}/steer)?$`,
  "i",
);
const projectUpload = new RegExp(`^projects/${uuid}/files/upload$`, "i");

export function sessionAttachmentRoute(method: string, path: string) {
  return (
    method === "POST" &&
    (path === "sessions" ||
      path === "sessions/creations" ||
      turnUpload.test(path) ||
      new RegExp(`^projects/${uuid}/employee/messages$`, "i").test(path) ||
      projectUpload.test(path) ||
      new RegExp(
        "^projects/" + uuid + "/library/intents/" + uuid + "/bytes$",
        "i",
      ).test(path))
  );
}
