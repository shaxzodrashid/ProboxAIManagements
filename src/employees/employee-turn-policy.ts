// Compatibility with the former pilot name applies only to advisory decisions.
// Every new intake goes to the primary model, including status and schedules.
export function followupMode() {
  const mode =
    (
      process.env.PROBOXAI_EMPLOYEE_MODEL_LED_DECISIONS_MODE ??
      process.env.PROBOXAI_EMPLOYEE_PRO_DECISIONS_MODE
    )?.trim() || "advice";
  return mode === "context" || mode === "shadow" || mode === "advice"
    ? mode
    : "off";
}
