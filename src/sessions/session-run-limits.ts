export const SESSION_IDLE_MINUTES = 120;
export const MAX_SESSION_MINUTES = 24 * 60;

// Only an operator can adjust the absolute cap. Never pass unchecked values
// to Node timers or to the Video broker's independent orphan timeout.
export function sessionMaxMinutes() {
  const setting = process.env.PROBOXAI_SESSION_MAX_MINUTES?.trim();
  if (!setting) return 12 * 60;
  const minutes = Number(setting);
  return /^\d+$/.test(setting) && minutes >= 1 && minutes <= MAX_SESSION_MINUTES
    ? minutes
    : SESSION_IDLE_MINUTES;
}
