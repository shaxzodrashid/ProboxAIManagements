-- Store a single privacy preference for online status and last-active display.
-- Missing policies keep the existing private default.
ALTER TYPE "ProfileAudienceField" ADD VALUE 'PRESENCE';
