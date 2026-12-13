import { BadRequestException } from "@nestjs/common";
import { normalizeAvatar } from "../accounts/profile-avatar-image";

const presets = new Set(["orbit", "mint", "sunset", "sky", "rose", "initials"]);
export async function prepareAvatar(value: string | undefined) {
  if (value === undefined) return undefined;
  if (presets.has(value)) return { key: value, bytes: null };
  const invalid = () =>
    new BadRequestException(
      "Choose an avatar or a square PNG/JPEG thumbnail up to 192 px.",
    );
  if (typeof value !== "string" || value.length > 65560) throw invalid();
  const photo = /^data:image\/(?:png|jpeg);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(
    value,
  );
  if (!photo) throw invalid();
  const input = Buffer.from(photo[1]!, "base64");
  if (input.length > 48 * 1024 || input.toString("base64") !== photo[1])
    throw invalid();
  // Only the normalized, metadata-free square is stored. The client never
  // supplies a storage path, remote URL, account photo ID or trusted digest.
  const normalized = await normalizeAvatar(input);
  if (normalized.width > 192 || normalized.bytes.length > 262144)
    throw invalid();
  return { key: "photo:" + normalized.sha256, bytes: normalized.bytes };
}
